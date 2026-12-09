// Publicador do Instagram da GC. Roda no GitHub Actions a cada 10 minutos e publica os posts do calendario.json que já venceram,
// pela API oficial do Instagram (login do Instagram, app próprio na Meta). Registra cada publicação em publicados.json.
// Ações (variável ACAO):
//   publicar  (padrão do agendamento) publica o que venceu, se o calendário estiver com "ativo": true
//   conferir  mostra a conta, a cota do dia e os últimos posts, sem publicar
//   teste     prepara o post POST_ID no Instagram (imagens, legenda, carrossel) e confere, sem publicar
//   midias    grava em feed.json os últimos posts do perfil (para saber o que já saiu)
//   insights  grava em insights.json alcance e engajamento da conta e dos posts (roda todo dia às 23h41)
//   estudo    grava em feed.json os posts do perfil com as métricas de cada um desde POST_ID (AAAA-MM-DD), para análise
// A cada post publicado (ou falha), comenta na issue "Avisos de publicação" do GitHub com quantos posts faltam.
// Variáveis: IG_TOKEN (segredo do GitHub), MIDIA_BASE (endereço público da pasta do repositório), IG_API_VERSAO (opcional).
const fs = require("fs"), path = require("path");
const RAIZ = path.resolve(__dirname, "..");
const API = "https://graph.instagram.com/" + (process.env.IG_API_VERSAO || "v25.0");
const TOKEN = process.env.IG_TOKEN || "";
const ACAO = process.env.ACAO || "publicar";
const POST_ID = (process.env.POST_ID || "").trim();
const BASE = (process.env.MIDIA_BASE || "").replace(/\/?$/, "/");
const ATRASO_MAX_H = 6, TENTATIVAS_MAX = 3, ESPERA_MAX_MIN = 12;   // ESPERA: se o próximo post vence em até 12 min, o robô espera e publica no horário

const cal = JSON.parse(fs.readFileSync(path.join(RAIZ, "calendario.json"), "utf8"));
const ARQ_PUB = path.join(RAIZ, "publicados.json");
const pub = fs.existsSync(ARQ_PUB) ? JSON.parse(fs.readFileSync(ARQ_PUB, "utf8")) : {};
const salvarPub = () => fs.writeFileSync(ARQ_PUB, JSON.stringify(pub, null, 2) + "\n", "utf8");
const espera = ms => new Promise(r => setTimeout(r, ms));
const hora = iso => new Date(iso).toLocaleString("pt-BR", { timeZone: "America/Fortaleza", dateStyle: "short", timeStyle: "short" });

async function ig(metodo, rota, params = {}) {
    const corpo = new URLSearchParams({ ...params, access_token: TOKEN });
    const r = metodo === "GET" ? await fetch(API + rota + "?" + corpo) : await fetch(API + rota, { method: "POST", body: corpo });
    const j = await r.json().catch(() => ({}));
    if (!r.ok || j.error) {
        const e = j.error || {};
        throw new Error("Instagram " + r.status + " em " + rota + ": " + (e.message || JSON.stringify(j).slice(0, 300)) + (e.error_user_msg ? " (" + e.error_user_msg + ")" : ""));
    }
    return j;
}
async function aguardarPronto(id, limiteS) {
    for (let t = 0; t <= limiteS; t += 5) {
        const s = await ig("GET", "/" + id, { fields: "status_code,status" });
        if (s.status_code === "FINISHED") return;
        if (s.status_code === "ERROR" || s.status_code === "EXPIRED") throw new Error("o Instagram recusou a mídia (" + s.status_code + "): " + (s.status || ""));
        await espera(5000);
    }
    throw new Error("a mídia " + id + " não ficou pronta em " + limiteS + " s");
}
const url = m => BASE + m.split("/").map(encodeURIComponent).join("/");
const ehVideo = m => /\.(mp4|mov)$/i.test(m);

// Monta o post no Instagram (container) e espera ele ficar pronto. Devolve o id para publicar.
async function preparar(p) {
    if (!BASE || BASE === "/") throw new Error("falta MIDIA_BASE (endereço público das mídias)");
    if (!p.midias || !p.midias.length) throw new Error("post sem mídia");
    let c;
    if (p.tipo === "story") {
        const m = p.midias[0];
        c = await ig("POST", "/me/media", ehVideo(m) ? { media_type: "STORIES", video_url: url(m) } : { media_type: "STORIES", image_url: url(m) });
        await aguardarPronto(c.id, ehVideo(m) ? 600 : 120);
        return c.id;
    }
    if (p.tipo === "reels") {
        // capa: imagem própria (p.capa, JPG 9:16 no repositório); sem ela o Instagram usa o primeiro quadro
        c = await ig("POST", "/me/media", { media_type: "REELS", video_url: url(p.midias[0]), caption: p.legenda, share_to_feed: "true", ...(p.capa ? { cover_url: url(p.capa) } : {}) });
        await aguardarPronto(c.id, 600);
        return c.id;
    }
    if (p.midias.length === 1) {
        c = await ig("POST", "/me/media", { image_url: url(p.midias[0]), caption: p.legenda });
        await aguardarPronto(c.id, 120);
        return c.id;
    }
    const filhos = [];
    for (const m of p.midias) {
        const f = await ig("POST", "/me/media", ehVideo(m) ? { media_type: "VIDEO", video_url: url(m), is_carousel_item: "true" } : { image_url: url(m), is_carousel_item: "true" });
        filhos.push({ id: f.id, video: ehVideo(m) });
    }
    for (const f of filhos) await aguardarPronto(f.id, f.video ? 600 : 120);
    c = await ig("POST", "/me/media", { media_type: "CAROUSEL", children: filhos.map(f => f.id).join(","), caption: p.legenda });
    await aguardarPronto(c.id, 120);
    return c.id;
}
// Se a mesma legenda (no mesmo formato, feed ou Reels) já está entre os últimos posts, não publica de novo.
async function jaNoFeed(p) {
    const alvo = (p.legenda || "").trim();
    if (!alvo || p.tipo === "story") return null;
    const r = await ig("GET", "/me/media", { fields: "id,caption,permalink,timestamp,media_product_type", limit: "15" });
    return (r.data || []).find(m => (m.caption || "").trim() === alvo && (m.media_product_type === "REELS") === (p.tipo === "reels")) || null;
}

// Aviso no GitHub (issue "Avisos de publicação"): chega por e-mail e no app do GitHub para o dono do repositório.
const TITULO_AVISOS = "Avisos de publicação";
async function avisar(texto) {
    const tk = process.env.GITHUB_TOKEN, repo = process.env.GITHUB_REPOSITORY, dono = process.env.GITHUB_REPOSITORY_OWNER;
    if (!tk || !repo) return;
    const h = { Authorization: "Bearer " + tk, Accept: "application/vnd.github+json", "Content-Type": "application/json", "User-Agent": "publicador-gc" };
    const base = "https://api.github.com/repos/" + repo;
    try {
        const abertas = await (await fetch(base + "/issues?state=open&per_page=100", { headers: h })).json();
        let issue = Array.isArray(abertas) ? abertas.find(i => i.title === TITULO_AVISOS && !i.pull_request) : null;
        if (!issue) issue = await (await fetch(base + "/issues", { method: "POST", headers: h, body: JSON.stringify({ title: TITULO_AVISOS, body: "Aqui o robô avisa cada post publicado e quantos ainda faltam no calendário." }) })).json();
        await fetch(base + "/issues/" + issue.number + "/comments", { method: "POST", headers: h, body: JSON.stringify({ body: texto + (dono ? "\n\n@" + dono : "") }) });
    } catch (e) { console.error("Aviso não enviado: " + e.message); }
}
function resumoFila() {
    const fila = cal.posts.filter(p => p.status === "agendado" && !(pub[p.id] || {}).media_id).sort((a, b) => new Date(a.quando) - new Date(b.quando));
    const pend = cal.posts.filter(p => p.status === "pendente").length;
    if (!fila.length) return "**O calendário acabou.** Não há mais posts agendados" + (pend ? " (e " + pend + " pendentes esperando você)" : "") + ". Hora de criar o próximo lote.";
    // fim da sequência diária: o primeiro buraco de mais de 1 dia (posts depois dele são de data fixa)
    let fim = 0;
    while (fim + 1 < fila.length && new Date(fila[fim + 1].quando) - new Date(fila[fim].quando) <= 1.5 * 864e5) fim++;
    const ult = fila[fim], dias = Math.ceil((new Date(ult.quando) - Date.now()) / 864e5), extras = fila.length - fim - 1;
    return "Faltam **" + fila.length + "** posts agendados. A sequência diária vai até " + hora(ult.quando) + " (" + dias + " dias)"
        + (extras ? ", e há mais " + extras + " com data fixa (" + fila.slice(fim + 1).map(p => p.id + " em " + hora(p.quando)).join(", ") + ")" : "") + "." + (pend ? " Pendentes esperando você: " + pend + "." : "")
        + (fila.length <= 10 ? "\n\n**Atenção:** o calendário está acabando. Hora de criar o próximo lote." : "") + "\nPróximo: " + fila[0].id + " · " + fila[0].titulo + " em " + hora(fila[0].quando) + ".";
}

// Lê os últimos posts do perfil (até 200) e grava em feed.json.
async function midias() {
    const todas = [];
    let after = null;
    for (let pag = 0; pag < 4; pag++) {
        const r = await ig("GET", "/me/media", { fields: "id,caption,media_type,media_product_type,permalink,timestamp", limit: "50", ...(after ? { after } : {}) });
        todas.push(...(r.data || []));
        after = r.paging && r.paging.next && r.paging.cursors ? r.paging.cursors.after : null;
        if (!after) break;
    }
    fs.writeFileSync(path.join(RAIZ, "feed.json"), JSON.stringify(todas, null, 2) + "\n", "utf8");
    console.log(todas.length + " posts lidos do perfil (feed.json)." + (todas.length ? " Do mais novo (" + hora(todas[0].timestamp) + ") ao mais antigo (" + hora(todas[todas.length - 1].timestamp) + ")." : ""));
}

// Coleta alcance e engajamento: da conta (últimos 7 dias) e de cada post recente. Grava em insights.json.
async function insights() {
    const conta = await ig("GET", "/me", { fields: "username,followers_count,follows_count,media_count" });
    const ate = Math.floor(Date.now() / 1000), desde = ate - 7 * 86400;
    const dias7 = {};
    for (const metr of ["reach", "views", "accounts_engaged", "total_interactions", "likes", "comments", "shares", "saves", "follows_and_unfollows", "profile_links_taps"]) {
        try {
            const r = await ig("GET", "/me/insights", { metric: metr, period: "day", metric_type: "total_value", since: String(desde), until: String(ate) });
            const d = (r.data || [])[0];
            dias7[metr] = d && d.total_value ? (d.total_value.breakdowns && d.total_value.breakdowns.length ? d.total_value.breakdowns : d.total_value.value) : null;
        } catch (e) { dias7[metr] = "erro: " + e.message.slice(0, 120); }
    }
    const lista = await ig("GET", "/me/media", { fields: "id,caption,media_type,media_product_type,permalink,timestamp", limit: "50" });
    const posts = [];
    for (const m of lista.data || []) {
        const met = {};
        for (const grupo of ["reach,views,likes,comments,shares,saved,total_interactions", "reach,likes,comments,shares,saved"]) {
            try {
                const r = await ig("GET", "/" + m.id + "/insights", { metric: grupo });
                for (const d of r.data || []) met[d.name] = (d.values && d.values[0] ? d.values[0].value : d.total_value && d.total_value.value);
                break;
            } catch (e) { met.erro = e.message.slice(0, 160); }
        }
        if (Object.keys(met).length > 1) delete met.erro;
        const nosso = Object.entries(pub).find(([, r]) => r.media_id === m.id);
        posts.push({ id: m.id, gc: nosso ? nosso[0] : null, quando: m.timestamp, tipo: m.media_product_type === "REELS" ? "reels" : m.media_type.toLowerCase(), link: m.permalink, inicio: (m.caption || "").split("\n")[0].slice(0, 80), metricas: met });
    }
    const saida = { coletado_em: new Date().toISOString(), conta, ultimos_7_dias: dias7, posts };
    fs.writeFileSync(path.join(RAIZ, "insights.json"), JSON.stringify(saida, null, 2) + "\n", "utf8");
    const ok = posts.filter(p => !p.metricas.erro).length;
    console.log("Insights de @" + conta.username + ": " + conta.followers_count + " seguidores, " + ok + " de " + posts.length + " posts com métricas.");
    console.log("Últimos 7 dias: alcance " + JSON.stringify(dias7.reach) + ", visualizações " + JSON.stringify(dias7.views) + ", contas engajadas " + JSON.stringify(dias7.accounts_engaged) + ", interações " + JSON.stringify(dias7.total_interactions));
    if (!ok && posts.length) console.log("Sem métricas: " + posts[0].metricas.erro + "\nFalta a permissão instagram_business_manage_insights no token (adicione no app da Meta e gere outro token).");
}

// Estudo do perfil: lê até 400 posts (como "midias", grava em feed.json) e soma as métricas de cada post publicado desde POST_ID
// (data AAAA-MM-DD; padrão: 60 dias atrás). Também imprime o alcance diário e os seguidores da conta no período (linha CONTA_JSON).
async function estudo() {
    const desde = /^\d{4}-\d{2}-\d{2}$/.test(POST_ID) ? POST_ID : new Date(Date.now() - 60 * 864e5).toISOString().slice(0, 10);
    const todas = [];
    let after = null;
    for (let pag = 0; pag < 8; pag++) {
        const r = await ig("GET", "/me/media", { fields: "id,caption,media_type,media_product_type,permalink,timestamp,like_count,comments_count", limit: "50", ...(after ? { after } : {}) });
        todas.push(...(r.data || []));
        after = r.paging && r.paging.next && r.paging.cursors ? r.paging.cursors.after : null;
        const ultimo = todas[todas.length - 1];
        if (!after || (todas.length >= 200 && ultimo && ultimo.timestamp.slice(0, 10) < desde)) break;
    }
    // Métricas por tipo: tenta o grupo completo, depois o básico; o que deu certo vale para os próximos do mesmo tipo.
    const GRUPOS = {
        REELS: ["reach,views,likes,comments,shares,saved,total_interactions,ig_reels_avg_watch_time,ig_reels_video_view_total_time", "reach,views,likes,comments,shares,saved,total_interactions"],
        FEED: ["reach,views,likes,comments,shares,saved,total_interactions,follows,profile_visits", "reach,views,likes,comments,shares,saved,total_interactions"]
    };
    const certo = {};
    let lidos = 0, falhas = 0;
    for (const m of todas) {
        if (m.timestamp.slice(0, 10) < desde) continue;
        const tipo = m.media_product_type === "REELS" ? "REELS" : "FEED";
        const met = {};
        for (const g of certo[tipo] ? [certo[tipo]] : GRUPOS[tipo]) {
            try {
                const r = await ig("GET", "/" + m.id + "/insights", { metric: g });
                for (const d of r.data || []) met[d.name] = d.values && d.values[0] ? d.values[0].value : d.total_value && d.total_value.value;
                certo[tipo] = g;
                delete met.erro;
                break;
            } catch (e) { met.erro = e.message.slice(0, 160); }
        }
        if (met.erro) falhas++; else lidos++;
        const nosso = Object.entries(pub).find(([, r]) => r.media_id === m.id);
        m.gc = nosso ? nosso[0] : null;
        m.metricas = met;
        await espera(150);
    }
    fs.writeFileSync(path.join(RAIZ, "feed.json"), JSON.stringify(todas, null, 2) + "\n", "utf8");
    console.log(todas.length + " posts lidos do perfil (feed.json). Métricas desde " + desde + ": " + lidos + " posts" + (falhas ? ", " + falhas + " sem métricas" : "") + ". Grupos: " + JSON.stringify(certo));
    // Conta: alcance por dia (janelas de 30 dias) e seguidores por dia (a API só guarda os últimos 30).
    const conta = { desde, alcance_dia: [], seguidores_dia: [], erros: [] };
    const fim = Math.floor(Date.now() / 1000);
    for (let ini = Math.floor(Date.parse(desde + "T03:00:00Z") / 1000); ini < fim; ini += 30 * 86400) {
        try {
            const r = await ig("GET", "/me/insights", { metric: "reach", period: "day", since: String(ini), until: String(Math.min(ini + 30 * 86400, fim)) });
            for (const v of ((r.data || [])[0] || {}).values || []) conta.alcance_dia.push([v.end_time.slice(0, 10), v.value]);
        } catch (e) { conta.erros.push("reach: " + e.message.slice(0, 140)); }
    }
    try {
        const r = await ig("GET", "/me/insights", { metric: "follower_count", period: "day", since: String(fim - 29 * 86400), until: String(fim) });
        for (const v of ((r.data || [])[0] || {}).values || []) conta.seguidores_dia.push([v.end_time.slice(0, 10), v.value]);
    } catch (e) { conta.erros.push("follower_count: " + e.message.slice(0, 140)); }
    console.log("CONTA_JSON " + JSON.stringify(conta));
}

async function conferir() {
    const eu = await ig("GET", "/me", { fields: "id,username,account_type" });
    console.log("Conta: @" + eu.username + " (" + eu.account_type + ", id " + eu.id + ")");
    const lim = await ig("GET", "/me/content_publishing_limit", { fields: "quota_usage,config" }).catch(e => ({ erro: e.message }));
    const d = (lim.data || [])[0];
    console.log(d ? "Cota de publicação: " + d.quota_usage + " de " + ((d.config || {}).quota_total || "?") + " nas últimas 24 h" : "Cota: " + (lim.erro || "sem resposta"));
    const ult = await ig("GET", "/me/media", { fields: "caption,permalink,timestamp", limit: "5" });
    console.log("Últimos posts:");
    for (const m of ult.data || []) console.log("  " + hora(m.timestamp) + "  " + m.permalink + "  " + (m.caption || "").split("\n")[0].slice(0, 60));
    const ag = cal.posts.filter(p => p.status === "agendado" && !(pub[p.id] || {}).media_id);
    console.log("Calendário " + (cal.ativo ? "ATIVO" : "desligado (\"ativo\": false)") + ": " + ag.length + " agendados, " + cal.posts.filter(p => p.status === "pendente").length + " pendentes, " + Object.values(pub).filter(r => r.media_id).length + " publicados.");
    if (BASE && BASE !== "/" && cal.posts[0]) {
        const teste = url(cal.posts[0].midias[0]), r = await fetch(teste, { method: "HEAD" });
        console.log("Mídia pública: " + r.status + " " + (r.headers.get("content-type") || "") + "  " + teste);
    }
}

async function publicar() {
    if (!cal.ativo) { console.log("Calendário desligado (\"ativo\": false). Nada publicado."); return; }
    const fila = () => cal.posts.filter(p => p.status === "agendado" && !(pub[p.id] || {}).media_id).sort((a, b) => new Date(a.quando) - new Date(b.quando));
    let agora = Date.now(), vencidos = fila().filter(p => new Date(p.quando) <= agora);
    if (!vencidos.length) {
        const prox = fila().find(p => new Date(p.quando) > agora);
        const falta = prox ? new Date(prox.quando) - agora : Infinity;
        if (falta > ESPERA_MAX_MIN * 60e3) {
            console.log("Nada para publicar agora." + (prox ? " Próximo: " + prox.id + " em " + hora(prox.quando) + "." : ""));
            return;
        }
        // chegou um pouco antes do horário: espera e publica na hora certa
        console.log("Esperando " + Math.ceil(falta / 1000) + " s para publicar " + prox.id + " às " + hora(prox.quando) + ".");
        await espera(falta + 2000);
        agora = Date.now();
        vencidos = fila().filter(p => new Date(p.quando) <= agora);
    }
    let falhas = 0;
    for (const p of vencidos) {
        const reg = pub[p.id] || (pub[p.id] = { tentativas: 0 });
        const atrasoH = (agora - new Date(p.quando)) / 3600e3;
        if (atrasoH > ATRASO_MAX_H) {
            if (!reg.atrasado) {
                reg.atrasado = true;
                reg.erro = "passou " + Math.round(atrasoH) + " h do horário; não publiquei para não atropelar o calendário";
                salvarPub(); falhas++;
                console.error("Atrasado: " + p.id + " (" + reg.erro + ")");
                await avisar("Não publiquei **" + p.id + " · " + p.titulo + "**: " + reg.erro + ". Peça ao Claude para remarcar.");
            }
            continue;
        }
        if (reg.tentativas >= TENTATIVAS_MAX) continue;
        try {
            reg.tentativas++;
            const existente = await jaNoFeed(p);
            if (existente) {
                Object.assign(reg, { media_id: existente.id, permalink: existente.permalink, publicado_em: existente.timestamp, obs: "já estava no feed" });
            } else {
                const criacao = await preparar(p);
                const m = await ig("POST", "/me/media_publish", { creation_id: criacao });
                const info = await ig("GET", "/" + m.id, { fields: "permalink,timestamp" }).catch(() => ({}));
                Object.assign(reg, { media_id: m.id, permalink: info.permalink || "", publicado_em: info.timestamp || new Date().toISOString() });
            }
            delete reg.erro;
            salvarPub();
            console.log("Publicado: " + p.id + " " + p.titulo + "  " + (reg.permalink || reg.media_id));
            const qtd = p.midias.length + (p.tipo === "reels" ? " vídeo" : p.midias.length > 1 ? " imagens" : " imagem");
            await avisar("Publicado: **" + p.id + " · " + p.titulo + "** (" + p.tipo + ", " + qtd + "), " + hora(reg.publicado_em) + ".\n" + (reg.permalink || "") + (p.obs ? "\n\nLembrete: " + p.obs + "." : "") + (p.stories ? "\n\n**Stories de apoio:** " + p.stories : "") + "\n\n" + resumoFila());
        } catch (e) {
            reg.erro = e.message;
            salvarPub(); falhas++;
            console.error("Falhou " + p.id + " (tentativa " + reg.tentativas + " de " + TENTATIVAS_MAX + "): " + e.message);
            await avisar("Falhou: **" + p.id + " · " + p.titulo + "** (tentativa " + reg.tentativas + " de " + TENTATIVAS_MAX + ").\n" + e.message + (reg.tentativas < TENTATIVAS_MAX ? "\n\nTento de novo em 10 minutos." : "\n\nDesisti deste post. Peça ao Claude para olhar."));
        }
    }
    if (falhas) process.exitCode = 1;   // o GitHub manda e-mail quando a execução falha
}

// Execução deste robô presa na fila do GitHub por mais de 30 min trava o ciclo de 10 minutos: o passo "Manter o ciclo"
// vê alguém na fila e não dispara o próximo (aconteceu de 07 a 09/12/2026, e só o agendador do GitHub, que roda poucas
// vezes, publicava). Cancela essas execuções antes de tudo, para o ciclo voltar no fim desta execução.
async function destravarCiclo() {
    const tk = process.env.GITHUB_TOKEN, repo = process.env.GITHUB_REPOSITORY, eu = Number(process.env.GITHUB_RUN_ID || 0);
    if (!tk || !repo) return;
    const h = { Authorization: "Bearer " + tk, Accept: "application/vnd.github+json", "User-Agent": "publicador-gc" };
    const base = "https://api.github.com/repos/" + repo + "/actions";
    try {
        const j = await (await fetch(base + "/workflows/publicar.yml/runs?per_page=30", { headers: h })).json();
        const presas = (j.workflow_runs || []).filter(r => r.id !== eu && ["queued", "waiting", "pending", "requested"].includes(r.status)
            && Date.now() - new Date(r.created_at) > 30 * 60e3);
        for (const r of presas) {
            let res = await fetch(base + "/runs/" + r.id + "/cancel", { method: "POST", headers: h });
            if (!res.ok) res = await fetch(base + "/runs/" + r.id + "/force-cancel", { method: "POST", headers: h });
            console.log("Execução presa " + r.id + " (na fila desde " + r.created_at + "): " + (res.ok ? "cancelada" : "não consegui cancelar, HTTP " + res.status) + ".");
        }
        // Se não há nenhuma execução viva na fila (as presas não contam), o próprio robô dispara o próximo ciclo. O passo
        // "Manter o ciclo" do workflow vê essa nova na fila e não dispara outra, então segue um ciclo só.
        const vivas = (j.workflow_runs || []).filter(r => r.id !== eu && ["queued", "waiting", "pending", "requested", "in_progress"].includes(r.status)
            && !presas.some(p => p.id === r.id));
        if (!vivas.length) {
            const amb = await (await fetch("https://api.github.com/repos/" + repo + "/environments/intervalo", { headers: h })).json().catch(() => ({}));
            const espera = Math.max(0, ...((amb.protection_rules || []).filter(x => x.type === "wait_timer").map(x => x.wait_timer)));
            if (espera >= 5) {
                const res = await fetch(base + "/workflows/publicar.yml/dispatches", { method: "POST", headers: { ...h, "Content-Type": "application/json" }, body: JSON.stringify({ ref: "main", inputs: { acao: "ciclo" } }) });
                console.log(res.ok ? "Ciclo religado: a próxima rodada sai em " + espera + " minutos." : "Não consegui religar o ciclo (HTTP " + res.status + ").");
            }
        }
    } catch (e) { console.error("Não consegui conferir a fila do robô: " + e.message); }
}

(async () => {
    await destravarCiclo();
    if (!TOKEN) {
        if (ACAO === "publicar") { console.log("Sem o segredo IG_TOKEN ainda. Nada a fazer."); return; }
        throw new Error("Falta o segredo IG_TOKEN (GitHub > Settings > Secrets and variables > Actions).");
    }
    if (ACAO === "conferir") return conferir();
    if (ACAO === "midias") return midias();
    if (ACAO === "insights") return insights();
    if (ACAO === "estudo") return estudo();
    if (ACAO === "aviso") { await avisar("Teste do canal de avisos: é aqui que chega cada post publicado.\n\n" + resumoFila()); console.log("Aviso de teste enviado.\n" + resumoFila()); return; }
    if (ACAO === "teste") {
        const p = cal.posts.find(x => x.id === POST_ID);
        if (!p) throw new Error("Post " + (POST_ID || "(vazio)") + " não está no calendário.");
        console.log("Preparando " + p.id + " (" + p.tipo + ", " + p.midias.length + (p.midias.length > 1 ? " mídias" : " mídia") + ") sem publicar...");
        const id = await preparar(p);
        console.log("OK: o Instagram aceitou as imagens e a legenda de " + p.id + " (container " + id + "). Nada foi publicado; o preparo expira sozinho em 24 h.");
        return;
    }
    return publicar();
})().catch(e => { console.error(e.message); process.exit(1); });
