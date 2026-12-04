const assert = require("assert");
const fs = require("fs");
const path = require("path");
const vm = require("vm");
const Module = require("module");

const store = new Map();

function live(key) {
    const entry = store.get(key);
    if (!entry) {
        return null;
    }
    if (entry.expireAt && entry.expireAt <= Date.now()) {
        store.delete(key);
        return null;
    }
    return entry;
}

const fakeKv = {
    createClient() {
        return {
            async get(key) {
                const entry = live(key);
                return entry ? entry.value : null;
            },
            async set(key, value) {
                const entry = live(key);
                store.set(key, { value, expireAt: entry ? entry.expireAt : null });
            },
            async del(key) {
                store.delete(key);
            },
            async incr(key) {
                const entry = live(key);
                const value = entry ? Number(entry.value) + 1 : 1;
                store.set(key, { value, expireAt: entry ? entry.expireAt : null });
                return value;
            },
            async expire(key, seconds) {
                const entry = live(key);
                if (!entry) {
                    return 0;
                }
                entry.expireAt = Date.now() + seconds * 1000;
                return 1;
            },
            async ttl(key) {
                const entry = store.get(key);
                if (!entry) {
                    return -2;
                }
                if (!entry.expireAt) {
                    return -1;
                }
                return Math.max(1, Math.ceil((entry.expireAt - Date.now()) / 1000));
            }
        };
    }
};

const originalRequire = Module.prototype.require;
Module.prototype.require = function (id) {
    if (id === "@vercel/kv") {
        return fakeKv;
    }
    return originalRequire.apply(this, arguments);
};

process.env.ADMIN_USERNAME = "admin";
process.env.ADMIN_PASSWORD = "secret-pass";
process.env.ADMIN_SESSION_SECRET = "session-secret";
process.env.KV_REST_API_URL = "https://example.upstash.io";
process.env.KV_REST_API_TOKEN = "token";

const login = require("../api/admin-login");
const pages = require("../api/page-config");

const NOTICE = "Foto da galeria não foi publicada: use uma URL https:// ou um caminho /foto.png. A foto anterior foi mantida; os demais campos foram salvos.";
const PAGE_KEY = "presselPageConfigV1:grupo5";

function mockRes() {
    return {
        statusCode: 0,
        headers: {},
        body: null,
        setHeader(name, value) { this.headers[name.toLowerCase()] = value; },
        status(code) { this.statusCode = code; return this; },
        json(obj) { this.body = obj; return this; }
    };
}

function mockReq(body, extra) {
    return Object.assign({
        method: "POST",
        headers: { "x-forwarded-for": "10.4.4.4" },
        body: body || {},
        query: {},
        socket: { remoteAddress: "10.4.4.4" }
    }, extra);
}

function storedConfig() {
    const entry = store.get(PAGE_KEY);
    return entry ? entry.value : null;
}

(async () => {
    const loginRes = mockRes();
    await login(mockReq({ username: "admin", password: "secret-pass" }), loginRes);
    assert.strictEqual(loginRes.statusCode, 200, JSON.stringify(loginRes.body));
    const cookie = loginRes.headers["set-cookie"];

    async function call(body) {
        const res = mockRes();
        await pages(mockReq(body, { headers: { cookie, "x-forwarded-for": "10.4.4.4" } }), res);
        return res;
    }

    const first = await call({
        page: "grupo5",
        imageUrl: "https://cdn.example/antiga.png",
        buttonUrl: "https://wa.me/5511",
        titleText: "Titulo antigo",
        descriptionText: "Desc",
        buttonText: "Entrar"
    });
    assert.strictEqual(first.statusCode, 200, JSON.stringify(first.body));
    assert.strictEqual(storedConfig().imageUrl, "https://cdn.example/antiga.png");

    const gallery = await call({
        page: "grupo5",
        imageUrl: "data:image/png;base64,iVBORw0KGgo=",
        buttonUrl: "https://wa.me/5599",
        titleText: "Titulo novo",
        descriptionText: "Desc nova",
        buttonText: "Ir"
    });
    assert.strictEqual(gallery.statusCode, 200, JSON.stringify(gallery.body));
    assert.strictEqual(gallery.body.config.imageUrl, "https://cdn.example/antiga.png");
    assert.strictEqual(gallery.body.config.buttonUrl, "https://wa.me/5599");
    assert.strictEqual(gallery.body.config.titleText, "Titulo novo");
    assert.strictEqual(gallery.body.config.descriptionText, "Desc nova");
    assert.strictEqual(gallery.body.config.buttonText, "Ir");
    assert.strictEqual(gallery.body.warning, NOTICE);
    assert.strictEqual(storedConfig().imageUrl, "https://cdn.example/antiga.png");
    assert.strictEqual(storedConfig().buttonUrl, "https://wa.me/5599");

    const omitted = await call({
        page: "grupo5",
        buttonUrl: "https://wa.me/5500",
        titleText: "Sem campo de foto"
    });
    assert.strictEqual(omitted.statusCode, 200, JSON.stringify(omitted.body));
    assert.strictEqual(storedConfig().imageUrl, "https://cdn.example/antiga.png");
    assert.strictEqual(storedConfig().buttonUrl, "https://wa.me/5500");

    const cleared = await call({
        page: "grupo5",
        imageUrl: "",
        buttonUrl: "https://wa.me/5500",
        titleText: "Foto limpa"
    });
    assert.strictEqual(cleared.statusCode, 200, JSON.stringify(cleared.body));
    assert.strictEqual(storedConfig().imageUrl, "");
    assert.strictEqual(storedConfig().titleText, "Foto limpa");

    await call({
        page: "grupo5",
        imageUrl: "https://cdn.example/antiga.png",
        buttonUrl: "https://wa.me/5511",
        titleText: "Restaurada"
    });
    assert.strictEqual(storedConfig().imageUrl, "https://cdn.example/antiga.png");

    for (const imageUrl of ["http://cdn.example/a.png", "//evil.example/a.png", "/\\evil", "javascript:alert(1)"]) {
        const res = await call({
            page: "grupo5",
            imageUrl,
            buttonUrl: "https://wa.me/2",
            titleText: "nao grava"
        });
        assert.strictEqual(res.statusCode, 400, imageUrl + " " + JSON.stringify(res.body));
        assert.match(res.body.error, /URL da foto recusada/);
        assert.strictEqual(storedConfig().imageUrl, "https://cdn.example/antiga.png");
        assert.strictEqual(storedConfig().titleText, "Restaurada");
    }

    const badLink = await call({
        page: "grupo5",
        imageUrl: "data:image/png;base64,aaaa",
        buttonUrl: "javascript:alert(1)",
        titleText: "nao grava link"
    });
    assert.strictEqual(badLink.statusCode, 400, JSON.stringify(badLink.body));
    assert.match(badLink.body.error, /Link invalido/);
    assert.strictEqual(storedConfig().imageUrl, "https://cdn.example/antiga.png");
    assert.strictEqual(storedConfig().buttonUrl, "https://wa.me/5511");

    const posts = [];
    const sandbox = {
        URL,
        console,
        location: { pathname: "/admin" },
        localStorage: { getItem() { return null; }, setItem() {} },
        fetch(url, options) {
            posts.push(JSON.parse(options.body));
            return Promise.resolve({
                ok: true,
                status: 200,
                text() {
                    return Promise.resolve(JSON.stringify({
                        ok: true,
                        config: {
                            imageUrl: "https://cdn.example/antiga.png",
                            buttonUrl: posts[posts.length - 1].buttonUrl,
                            titleText: posts[posts.length - 1].titleText || "",
                            descriptionText: posts[posts.length - 1].descriptionText || "",
                            buttonText: posts[posts.length - 1].buttonText || ""
                        }
                    }));
                }
            });
        },
        document: {
            readyState: "complete",
            addEventListener() {},
            querySelector() { return null; }
        }
    };
    sandbox.window = sandbox;
    vm.runInNewContext(
        fs.readFileSync(path.join(__dirname, "../admin-config.js"), "utf8"),
        sandbox,
        { filename: "admin-config.js" }
    );
    const api = sandbox.PresselAdminConfig;
    assert.match(api.galleryImageNotice("data:image/png;base64,aaaa"), /foto anterior foi mantida/i);

    await api.saveServerPageConfig("grupo5", {
        imageUrl: "data:image/png;base64,aaaa",
        buttonUrl: "https://wa.me/5599",
        titleText: "Com galeria",
        descriptionText: "Texto",
        buttonText: "Ir"
    });
    assert.strictEqual(Object.prototype.hasOwnProperty.call(posts[0], "imageUrl"), false);
    assert.strictEqual(posts[0].buttonUrl, "https://wa.me/5599");

    await api.saveServerPageConfig("grupo5", {
        imageUrl: "",
        buttonUrl: "https://wa.me/1",
        titleText: "",
        descriptionText: "",
        buttonText: ""
    });
    assert.strictEqual(posts[1].imageUrl, "");

    console.log("ALL CHECKS PASSED");
})().catch((error) => {
    console.error(error);
    process.exit(1);
});
