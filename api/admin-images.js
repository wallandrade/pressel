const { ensureAdminSession } = require("./_admin-auth");
const { isKvConfigured, getKvClient } = require("./_kv");

const IMAGE_LIBRARY_KEY = "presselAdminImageLibraryDbV1";
const MAX_ITEMS = 30;
const MAX_BASE64_LENGTH = 2_800_000;
// O painel limita o arquivo a 2 MB; no servidor aceitamos um pouco mais de folga.
const MAX_IMAGE_BYTES = 2 * 1024 * 1024 + 64 * 1024;
const DATA_URL_PATTERN = /^data:(image\/(?:png|jpeg|jpg|webp|gif));base64,([A-Za-z0-9+/]+={0,2})$/;

function hasValidSignature(mime, bytes) {
    const startsWith = (sig, offset) => sig.every((b, i) => bytes[(offset || 0) + i] === b);

    if (mime === "image/png") {
        return startsWith([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    }
    if (mime === "image/jpeg" || mime === "image/jpg") {
        return startsWith([0xff, 0xd8, 0xff]);
    }
    if (mime === "image/gif") {
        return startsWith([0x47, 0x49, 0x46, 0x38, 0x37, 0x61]) || startsWith([0x47, 0x49, 0x46, 0x38, 0x39, 0x61]);
    }
    if (mime === "image/webp") {
        return startsWith([0x52, 0x49, 0x46, 0x46]) && startsWith([0x57, 0x45, 0x42, 0x50], 8);
    }
    return false;
}

// Retorna "" se valido ou a mensagem de erro.
function validateImageDataUrl(src) {
    if (src.length > MAX_BASE64_LENGTH) {
        return "Imagem muito grande para salvar.";
    }

    const match = DATA_URL_PATTERN.exec(src);
    if (!match) {
        return "Formato invalido. Envie PNG, JPG, WEBP ou GIF.";
    }

    const bytes = Buffer.from(match[2], "base64");
    if (bytes.length === 0) {
        return "Imagem invalida.";
    }
    if (bytes.length > MAX_IMAGE_BYTES) {
        return "Imagem muito grande para salvar.";
    }
    if (!hasValidSignature(match[1], bytes)) {
        return "O conteudo do arquivo nao corresponde a uma imagem valida.";
    }

    return "";
}

function normalizeLibrary(list) {
    if (!Array.isArray(list)) {
        return [];
    }

    return list
        .filter((item) => item && typeof item.id === "string" && typeof item.src === "string")
        .slice(0, MAX_ITEMS);
}

function parseJsonBody(req) {
    return new Promise((resolve, reject) => {
        if (!req.body) {
            resolve({});
            return;
        }

        if (typeof req.body === "object") {
            resolve(req.body);
            return;
        }

        try {
            resolve(JSON.parse(req.body));
        } catch (error) {
            reject(new Error("JSON invalido."));
        }
    });
}

async function getLibrary() {
    const kv = getKvClient();
    const list = await kv.get(IMAGE_LIBRARY_KEY);
    return normalizeLibrary(list);
}

async function saveLibrary(items) {
    const kv = getKvClient();
    await kv.set(IMAGE_LIBRARY_KEY, normalizeLibrary(items));
}

function mergeWithDedupBySrc(newSrc, current) {
    const filtered = current.filter((item) => item.src !== newSrc);
    return [
        {
            id: Date.now().toString(36) + Math.random().toString(36).slice(2),
            src: newSrc
        },
        ...filtered
    ].slice(0, MAX_ITEMS);
}

module.exports = async (req, res) => {
    res.setHeader("Cache-Control", "no-store");

    if (!ensureAdminSession(req, res)) {
        return;
    }

    if (!isKvConfigured()) {
        res.status(500).json({ ok: false, error: "Banco de imagens (KV/Redis) nao configurado." });
        return;
    }

    try {
        if (req.method === "GET") {
            const items = await getLibrary();
            res.status(200).json({ ok: true, items });
            return;
        }

        if (req.method === "POST") {
            const body = await parseJsonBody(req);
            const src = String(body.src || "").trim();

            if (!src) {
                res.status(400).json({ ok: false, error: "Imagem invalida." });
                return;
            }

            const validationError = validateImageDataUrl(src);
            if (validationError) {
                res.status(400).json({ ok: false, error: validationError });
                return;
            }

            const current = await getLibrary();
            const next = mergeWithDedupBySrc(src, current);

            await saveLibrary(next);
            res.status(200).json({ ok: true, items: next });
            return;
        }

        if (req.method === "DELETE") {
            const id = String((req.query && req.query.id) || "").trim();
            if (!id) {
                res.status(400).json({ ok: false, error: "ID da imagem nao informado." });
                return;
            }

            const current = await getLibrary();
            const next = current.filter((item) => item.id !== id);
            await saveLibrary(next);
            res.status(200).json({ ok: true, items: next });
            return;
        }

        res.status(405).json({ ok: false, error: "Metodo nao permitido." });
    } catch (error) {
        res.status(500).json({ ok: false, error: "Erro ao processar biblioteca de imagens." });
    }
};
