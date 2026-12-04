const crypto = require("crypto");

const { isKvConfigured, getKvClient } = require("./_kv");

const SESSION_COOKIE_NAME = "pressel_admin_session";
const SESSION_DURATION_SECONDS = 60 * 60 * 8;

// Limite de tentativas de login por IP.
const MAX_FAILED_ATTEMPTS = 5;
const LOCK_WINDOW_SECONDS = 15 * 60;
const FAIL_KEY_PREFIX = "presselLoginFail:";

// Fallback em memoria (por instancia) caso o Redis/KV nao esteja disponivel.
const memoryFailures = new Map();

function normalizeCredential(value) {
    return String(value || "").trim();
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
            reject(new Error("Corpo de requisicao invalido."));
        }
    });
}

function sha256(value) {
    return crypto.createHash("sha256").update(String(value), "utf8").digest();
}

// Comparacao em tempo constante: compara hashes SHA-256 (sempre 32 bytes).
function safeEqual(a, b) {
    return crypto.timingSafeEqual(sha256(a), sha256(b));
}

function getClientIp(req) {
    const headers = req.headers || {};
    const forwarded = String(headers["x-vercel-forwarded-for"] || headers["x-real-ip"] || headers["x-forwarded-for"] || "")
        .split(",")[0]
        .trim();
    const ip = forwarded || (req.socket && req.socket.remoteAddress) || "unknown";
    return crypto.createHash("sha256").update(ip).digest("hex").slice(0, 32);
}

function memoryPrune(now) {
    memoryFailures.forEach((entry, key) => {
        if (entry.resetAt <= now) {
            memoryFailures.delete(key);
        }
    });
}

async function readTtl(kv, key) {
    try {
        return Number(await kv.ttl(key));
    } catch (error) {
        return -1;
    }
}

// Garante expiracao da chave. Retorna o TTL em segundos, ou 0 se nao deu
// para confirmar (a chave e removida: nunca bloqueia sem TTL).
async function ensureFailureTtl(kv, key, count) {
    let ttl = await readTtl(kv, key);
    if (count === 1 || ttl < 0) {
        try {
            await kv.expire(key, LOCK_WINDOW_SECONDS);
        } catch (error) {
            // confere o TTL abaixo; expire que falha nao pode deixar a chave eterna
        }
        ttl = await readTtl(kv, key);
    }

    if (ttl > 0) {
        return ttl;
    }

    try {
        await kv.del(key);
    } catch (error) {
        // sem TTL confirmado: o chamador nao bloqueia por esta chave
    }
    return 0;
}

function memoryRegisterFailure(ipKey) {
    const now = Date.now();
    memoryPrune(now);
    const entry = memoryFailures.get(ipKey);
    if (!entry || entry.resetAt <= now) {
        memoryFailures.set(ipKey, { count: 1, resetAt: now + LOCK_WINDOW_SECONDS * 1000 });
        return;
    }
    entry.count += 1;
}

async function getLockState(ipKey) {
    // Retorna { locked, retryAfter }.
    if (isKvConfigured()) {
        try {
            const kv = getKvClient();
            const key = FAIL_KEY_PREFIX + ipKey;
            const count = Number(await kv.get(key)) || 0;
            if (count >= MAX_FAILED_ATTEMPTS) {
                const ttl = await ensureFailureTtl(kv, key, count);
                if (ttl > 0) {
                    return { locked: true, retryAfter: ttl };
                }
            } else {
                return { locked: false, retryAfter: 0 };
            }
        } catch (error) {
            // cai para a memoria
        }
    }

    const now = Date.now();
    memoryPrune(now);
    const entry = memoryFailures.get(ipKey);
    if (entry && entry.count >= MAX_FAILED_ATTEMPTS) {
        return { locked: true, retryAfter: Math.max(1, Math.ceil((entry.resetAt - now) / 1000)) };
    }
    return { locked: false, retryAfter: 0 };
}

async function registerFailure(ipKey) {
    if (isKvConfigured()) {
        try {
            const kv = getKvClient();
            const key = FAIL_KEY_PREFIX + ipKey;
            const count = Number(await kv.incr(key));
            const ttl = await ensureFailureTtl(kv, key, count);
            if (ttl > 0) {
                return;
            }
        } catch (error) {
            try {
                await getKvClient().del(FAIL_KEY_PREFIX + ipKey);
            } catch (ignore) {
                // sem TTL confirmado: nao deixar a chave decidir o bloqueio
            }
        }
    }

    memoryRegisterFailure(ipKey);
}

async function clearFailures(ipKey) {
    memoryFailures.delete(ipKey);
    if (isKvConfigured()) {
        try {
            await getKvClient().del(FAIL_KEY_PREFIX + ipKey);
        } catch (error) {
            // sem problema: a janela expira sozinha
        }
    }
}

function signValue(value, secret) {
    return crypto.createHmac("sha256", secret).update(value).digest("base64url");
}

function issueToken(secret) {
    const payload = {
        exp: Date.now() + SESSION_DURATION_SECONDS * 1000,
        nonce: crypto.randomBytes(16).toString("hex")
    };

    const payloadRaw = Buffer.from(JSON.stringify(payload)).toString("base64url");
    const signature = signValue(payloadRaw, secret);
    return payloadRaw + "." + signature;
}

module.exports = async (req, res) => {
    if (req.method !== "POST") {
        res.status(405).json({ ok: false, error: "Metodo nao permitido." });
        return;
    }

    const adminUser = normalizeCredential(process.env.ADMIN_USERNAME);
    const adminPass = normalizeCredential(process.env.ADMIN_PASSWORD);
    const adminSecret = normalizeCredential(process.env.ADMIN_SESSION_SECRET);

    if (!adminUser || !adminPass || !adminSecret) {
        res.status(500).json({ ok: false, error: "Credenciais administrativas nao configuradas no servidor." });
        return;
    }

    res.setHeader("Cache-Control", "no-store");

    try {
        const ipKey = getClientIp(req);

        const lock = await getLockState(ipKey);
        if (lock.locked) {
            res.setHeader("Retry-After", String(lock.retryAfter));
            res.status(429).json({
                ok: false,
                error: "Muitas tentativas. Tente novamente em alguns minutos."
            });
            return;
        }

        const body = await parseJsonBody(req);
        const username = normalizeCredential(body.username);
        const password = normalizeCredential(body.password);

        // Avalia usuario e senha sempre (sem curto-circuito), em tempo constante.
        const userOk = safeEqual(username, adminUser);
        const passOk = safeEqual(password, adminPass);

        if (!(userOk && passOk)) {
            await registerFailure(ipKey);
            res.status(401).json({ ok: false, error: "Usuario ou senha invalidos." });
            return;
        }

        await clearFailures(ipKey);

        const token = issueToken(adminSecret);
        const cookie = [
            SESSION_COOKIE_NAME + "=" + token,
            "HttpOnly",
            "Secure",
            "SameSite=Strict",
            "Path=/",
            "Max-Age=" + SESSION_DURATION_SECONDS
        ].join("; ");

        res.setHeader("Set-Cookie", cookie);
        res.status(200).json({ ok: true });
    } catch (error) {
        res.status(400).json({ ok: false, error: error.message || "Erro ao processar requisicao." });
    }
};
