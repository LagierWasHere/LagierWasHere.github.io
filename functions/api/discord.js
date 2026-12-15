export async function onRequestPost({ request, env }) {
  const signature = request.headers.get("X-Signature-Ed25519");
  const timestamp = request.headers.get("X-Signature-Timestamp");
  const body = await request.text();

  if (!signature || !timestamp || !env.DISCORD_PUBLIC_KEY) {
    return new Response("Missing signature or public key", { status: 401 });
  }
  if (!(await verifyDiscordSignature(body, signature, timestamp, env.DISCORD_PUBLIC_KEY))) {
    return new Response("Invalid request signature", { status: 401 });
  }

  let interaction;
  try {
    interaction = JSON.parse(body);
  } catch {
    return new Response("Invalid JSON", { status: 400 });
  }

  if (interaction.type === 1) return json({ type: 1 });
  if (interaction.type === 4) {
    const focusedOption = (interaction.data.options || []).find((option) => option.focused);
    if (!focusedOption || focusedOption.name !== "title") {
      return json({ type: 8, data: { choices: [] } });
    }

    let novels = [];
    try {
      const raw = env.RECS_KV ? await env.RECS_KV.get("novels") : null;
      const parsed = raw ? JSON.parse(raw) : [];
      novels = Array.isArray(parsed) ? parsed : [];
    } catch {
      novels = [];
    }

    const query = String(focusedOption.value || "").trim().toLowerCase();
    const choices = novels
      .filter((novel) => String(novel.title || "").toLowerCase().includes(query))
      .slice(0, 25)
      .map((novel) => {
        const title = String(novel.title || "").trim();
        return { name: title.slice(0, 100), value: title.slice(0, 100) };
      })
      .filter((choice) => choice.name);

    return json({ type: 8, data: { choices } });
  }
  if (interaction.type !== 2 && interaction.type !== 3) return new Response("Unhandled interaction", { status: 400 });
  if (!env.RECS_KV) return json({ type: 4, data: { content: "RECS_KV is not configured.", flags: 64 } });

  const userId = interaction.member?.user?.id || interaction.user?.id;
  if (env.ALLOWED_DISCORD_ID && userId !== env.ALLOWED_DISCORD_ID) {
    return json({ type: 4, data: { content: "Only the site owner can manage recommendations and hosts.", flags: 64 } });
  }

  if (interaction.type === 3) return handleDeleteMenuInteraction(interaction, env);

  const options = Object.fromEntries((interaction.data.options || []).map((option) => [option.name, option.value]));
  const commandName = interaction.data.name;

  if (commandName === "add-service") {
    const url = String(options.url || "").trim();
    try {
      new URL(url);
    } catch {
      return json({ type: 4, data: { content: "Please provide a valid service URL.", flags: 64 } });
    }

    let services;
    try {
      const raw = await env.RECS_KV.get("services");
      services = raw ? JSON.parse(raw) : [];
      if (!Array.isArray(services)) throw new Error("Stored services value must be an array");
    } catch {
      return json({ type: 4, data: { content: "The services store is invalid or unavailable.", flags: 64 } });
    }

    const service = {
      name: String(options.name).trim(),
      url,
      subdomain: String(options.subdomain || new URL(url).hostname).trim(),
      access: String(options.access || "PUBLIC").trim().toUpperCase(),
      description: String(options.description || "").trim(),
      tags: String(options.tags || "").split(",").map((tag) => tag.trim()).filter(Boolean).map((tag) => tag.startsWith("#") ? tag : `#${tag}`),
      addedAt: new Date().toISOString()
    };

    services = services.filter((item) => item.url !== service.url);
    services.unshift(service);
    await env.RECS_KV.put("services", JSON.stringify(services));

    return json({ type: 4, data: { content: `Added ${service.name} to lagierr.me/host.`, flags: 64 } });
  }

  if (commandName === "del-host") {
    let services;
    try {
      const raw = await env.RECS_KV.get("services");
      services = raw ? JSON.parse(raw) : [];
      if (!Array.isArray(services)) throw new Error("Stored services value must be an array");
    } catch {
      return json({ type: 4, data: { content: "The services store is invalid or unavailable.", flags: 64 } });
    }

    return json({
      type: 4,
      data: { ...await deleteMenuMessage("host", services, 0), flags: 64 }
    });
  }

  let novels;
  try {
    const raw = await env.RECS_KV.get("novels");
    novels = raw ? JSON.parse(raw) : [];
    if (!Array.isArray(novels)) throw new Error("Stored novels value must be an array");
  } catch {
    return json({ type: 4, data: { content: "The recommendations store is invalid or unavailable.", flags: 64 } });
  }

  if (commandName === "add-rec") {
    const category = String(options.category || "FANTASY").toUpperCase();
    const tags = String(options.tags || "").split(",").map((tag) => tag.trim()).filter(Boolean).map((tag) => tag.startsWith("#") ? tag : `#${tag}`);
    const novel = {
      title: String(options.title).trim(),
      category,
      isPeak: Boolean(options.peak),
      status: Boolean(options.peak) ? "PEAK" : String(options.status || "FINISHED").trim().toUpperCase(),
      tags: tags.length ? tags : [`#${category}`],
      note: String(options.note).trim(),
      addedAt: new Date().toISOString()
    };
    novels.unshift(novel);
    await env.RECS_KV.put("novels", JSON.stringify(novels));
    return json({ type: 4, data: { content: `Added ${novel.title} to lagierr.me/recs.`, flags: 64 } });
  }

  if (commandName === "del-rec") {
    return json({
      type: 4,
      data: { ...await deleteMenuMessage("novel", novels, 0), flags: 64 }
    });
  }

  return json({ type: 4, data: { content: "Unknown command.", flags: 64 } });
}

async function handleDeleteMenuInteraction(interaction, env) {
  const match = /^delete:(novel|host):(select|page):(\d+)$/.exec(interaction.data.custom_id || "");
  if (!match) {
    return json({ type: 7, data: { content: "This delete menu is no longer available.", components: [] } });
  }

  const [, type, action, requestedPage] = match;
  const key = type === "novel" ? "novels" : "services";
  let records;
  try {
    const raw = await env.RECS_KV.get(key);
    records = raw ? JSON.parse(raw) : [];
    if (!Array.isArray(records)) throw new Error(`Stored ${key} value must be an array`);
  } catch {
    return json({
      type: 7,
      data: { content: `The ${type === "novel" ? "recommendations" : "services"} store is invalid or unavailable.`, components: [] }
    });
  }

  const page = Number(requestedPage || 0);
  if (action === "page") {
    return json({ type: 7, data: await deleteMenuMessage(type, records, page) });
  }

  const [index, fingerprint] = String(interaction.data.values?.[0] || "").split(":");
  const selectedIndex = Number(index);
  if (!Number.isInteger(selectedIndex) || selectedIndex < page * 25 || selectedIndex >= Math.min((page + 1) * 25, records.length)) {
    return json({ type: 7, data: await deleteMenuMessage(type, records, 0, "That item is no longer available. Please choose again.") });
  }
  if (fingerprint !== await recordFingerprint(records[selectedIndex])) {
    return json({ type: 7, data: await deleteMenuMessage(type, records, 0, "The list changed. Please choose the item again.") });
  }

  const [removed] = records.splice(selectedIndex, 1);
  await env.RECS_KV.put(key, JSON.stringify(records));
  const label = type === "novel" ? removed.title : removed.name;
  const itemName = String(label || (type === "novel" ? "recommendation" : "host")).slice(0, 100);
  return json({ type: 7, data: await deleteMenuMessage(type, records, Math.min(page, Math.max(0, Math.ceil(records.length / 25) - 1)), `Removed ${itemName}.`) });
}

async function deleteMenuMessage(type, records, page, notice = "") {
  const isNovel = type === "novel";
  const noun = isNovel ? "recommendation" : "host";
  const pageCount = Math.ceil(records.length / 25);
  if (!records.length) {
    return { content: notice || `There are no ${isNovel ? "recommendations" : "hosts"} to delete.`, components: [] };
  }

  const currentPage = Math.max(0, Math.min(page, pageCount - 1));
  const start = currentPage * 25;
  const options = await Promise.all(records.slice(start, start + 25).map(async (record, offset) => {
    const label = String((isNovel ? record.title : record.name || record.subdomain || record.url) || "Unnamed");
    return {
      label: label.slice(0, 100) || `Unnamed ${noun}`,
      value: `${start + offset}:${await recordFingerprint(record)}`
    };
  }));
  const components = [{
    type: 1,
    components: [{
      type: 3,
      custom_id: `delete:${type}:select:${currentPage}`,
      placeholder: `Choose a ${noun} to delete`,
      min_values: 1,
      max_values: 1,
      options
    }]
  }];

  if (pageCount > 1) {
    components.push({
      type: 1,
      components: [
        {
          type: 2,
          custom_id: `delete:${type}:page:${currentPage - 1}`,
          label: "Previous",
          style: 2,
          disabled: currentPage === 0
        },
        {
          type: 2,
          custom_id: `delete:${type}:page:${currentPage + 1}`,
          label: "Next",
          style: 2,
          disabled: currentPage === pageCount - 1
        }
      ]
    });
  }

  const heading = `Select a ${noun} to delete (${start + 1}-${start + options.length} of ${records.length}).`;
  return { content: notice ? `${notice}\n${heading}` : heading, components };
}

async function recordFingerprint(record) {
  const bytes = new TextEncoder().encode(JSON.stringify(record));
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
  return Array.from(digest.slice(0, 8), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

function json(value) {
  return new Response(JSON.stringify(value), { headers: { "Content-Type": "application/json" } });
}

function hexToBytes(hex) {
  if (!/^[\da-f]{2,}$/i.test(hex) || hex.length % 2 !== 0) throw new Error("Invalid hex");
  return Uint8Array.from(hex.match(/../g), (pair) => Number.parseInt(pair, 16));
}

async function verifyDiscordSignature(body, signature, timestamp, publicKey) {
  try {
    const key = await crypto.subtle.importKey("raw", hexToBytes(publicKey), { name: "Ed25519" }, false, ["verify"]);
    return crypto.subtle.verify("Ed25519", key, hexToBytes(signature), new TextEncoder().encode(timestamp + body));
  } catch {
    return false;
  }
}
