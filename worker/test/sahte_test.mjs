// Worker'ı sahte Telegram/Gemini/GitHub ile uçtan uca dener.
// hafta_ornek.json: 29 Eylül 2026 listesinin sabit kopyası (cikti/hafta.json her hafta değişir)
import fs from "node:fs";
import worker, { sayiDenetimi, esc, veriOnbellegi, telegramBekleme } from "../src/index.js";

const hafta = JSON.parse(fs.readFileSync(new URL("./hafta_ornek.json", import.meta.url)));
const gundem = JSON.parse(fs.readFileSync(new URL("./gundem_ornek.json", import.meta.url)));
const giden = [];
const kv = new Map();
const kvEk = new Map(); // anahtar → { metadata, expiration }
const kvOkuma = []; // ONBELLEK.get çağrıları
let gundemYok = false; // perşembeden önce gundem.json henüz yoksa
let dunyaYok = false; // ilk cumartesiden önce dunya.json henüz yoksa
const dunya = JSON.parse(fs.readFileSync(new URL("./dunya_ornek.json", import.meta.url)));
let geminiYogun = false; // tüm Gemini modelleri 503 versin
let geminiZamanAsimi = false; // tüm Gemini çağrıları zaman aşımına uğrasın
let detayDosyasi = null; // pazartesi hazırlanan detay.json (null: henüz yok)
// Sahte saat: zaman aşımları gerçekten beklenmeden saat ileri alınır (en kötü durum senaryosu)
let saatKaydi = 0;
const gercekNow = Date.now; Date.now = () => gercekNow() + saatKaydi;
let sonSure = 0; // kodun en son istediği süre sınırı (ms)
const gercekTimeout = AbortSignal.timeout.bind(AbortSignal);
AbortSignal.timeout = (ms) => { sonSure = ms; return gercekTimeout(ms); };
let yavasKaynak = false; // EuropePMC/NCBI yanıtsız, Gemini zaman aşımı saati ilerletir
const zamanAsimiHatasi = () => new DOMException("The operation was aborted due to timeout", "TimeoutError");
globalThis.fetch = async (url, opt = {}) => {
  url = String(url);
  const json = (o, s = 200) => new Response(JSON.stringify(o), { status: s, headers: { "content-type": "application/json" } });
  if (url.includes("raw.githubusercontent") && url.endsWith("gundem.json"))
    return gundemYok ? new Response("404: Not Found", { status: 404 }) : json(gundem);
  if (url.includes("raw.githubusercontent") && url.endsWith("dunya.json"))
    return dunyaYok ? new Response("404: Not Found", { status: 404 }) : json(dunya);
  if (url.includes("raw.githubusercontent") && url.endsWith("detay.json"))
    return detayDosyasi ? json(detayDosyasi) : new Response("404: Not Found", { status: 404 });
  if (url.includes("raw.githubusercontent")) return json(hafta);
  if (url.includes("api.telegram.org")) {
    const metod = url.split("/").pop();
    giden.push({ metod, govde: JSON.parse(opt.body), t: Date.now() });
    return json({ ok: true, result: {} });
  }
  if (yavasKaynak && (url.includes("europepmc") || url.includes("eutils.ncbi"))) {
    giden.push({ metod: "KAYNAK_YAVAS", sinyal: opt.signal instanceof AbortSignal, sure: sonSure });
    saatKaydi += sonSure;
    throw zamanAsimiHatasi();
  }
  if (url.includes("generativelanguage") && geminiZamanAsimi) {
    giden.push({ metod: "GEMINI_ZAMAN_ASIMI", sinyal: opt.signal instanceof AbortSignal, sure: sonSure });
    if (yavasKaynak) saatKaydi += sonSure;
    throw zamanAsimiHatasi();
  }
  if (url.includes("generativelanguage") && geminiYogun) {
    giden.push({ metod: "GEMINI_503", model: url.split("/models/")[1].split(":")[0] });
    return new Response("overloaded", { status: 503 });
  }
  if (url.includes("api.groq.com")) {
    const g = JSON.parse(opt.body);
    giden.push({ metod: "GROQ", model: g.model, json: g.response_format?.type, semaVar: g.messages[0].content.includes('"ana_bulgular"') });
    return json({ choices: [{ message: { content: "```json\n" + JSON.stringify({ baslik_tr: "Groq başlığı", tek_cumle: "Groq özeti", tasarim: "RCT", ana_bulgular: ["HR 0,8"], sinirliliklar: ["Tek merkez"], pratige_etkisi: "Sınırlı" }) + "\n```" } }] });
  }
  if (url.includes("generativelanguage")) {
    const g = JSON.parse(opt.body);
    const girdi = g.contents[0].parts[0].text;
    giden.push({ metod: "GEMINI", tamMetin: girdi.includes("TAM METİN:"), uzunluk: girdi.length, soru: girdi.includes("SORU:") });
    if (girdi.includes("SORU:")) return json({ candidates: [{ content: { parts: [{ text: JSON.stringify({ cevap: "Dışlama kriterleri Methods bölümünde: acil ameliyat." }) }] } }] });
    const d = { baslik_tr: "ICG anjiyografi ve anastomotic leak", tek_cumle: "Test <cümlesi> & özel karakter.",
      tasarim: "8 RCT'nin meta-analizi", pico: { P: "Kolorektal rezeksiyon", I: "ICG-FA", C: "Standart", O: "AL" },
      ana_bulgular: ["RR 0.68 (95% CI 0.58-0.81)"], guclu_yanlar: ["TSA"], sinirliliklar: ["Heterojen tanım"],
      pratige_etkisi: "Test", journal_club_sorulari: ["Soru 1?", "Soru 2?"] };
    return json({ candidates: [{ content: { parts: [{ text: JSON.stringify(d) }] } }] });
  }
  if (url.includes("api.notion.com")) {
    const g = opt.body ? JSON.parse(opt.body) : {};
    giden.push({ metod: "NOTION", yol: url.split("/v1/")[1], yontem: opt.method, govde: g });
    return json({ id: "sayfa-" + giden.length, url: "https://notion.so/sayfa-" + giden.length });
  }
  if (url.includes("europepmc")) {
    return new Response("<article><body><sec><title>Methods</title><p>" + "Uzun metin. ".repeat(400) + "</p></sec><ref-list>KAYNAKLAR</ref-list></body></article>");
  }
  throw new Error("beklenmeyen istek " + url);
};
const env = { TELEGRAM_TOKEN: "T", GEMINI_API_KEY: "G", GROQ_API_KEY: "Q", WEBHOOK_SECRET: "S", IZINLI_KULLANICI: "111",
  VERI_URL: "https://raw.githubusercontent.com/x/y/main/cikti/hafta.json",
  NOTION_TOKEN: "N", NOTION_ARSIV_DB: "arsivdb", NOTION_ICERIK_DB: "icerikdb",
  // Testler veri dosyalarını çalışırken değiştirir: bellek önbelleği kapalı (31. bölümde ayrıca denenir)
  VERI_ONBELLEK_SN: "0",
  ONBELLEK: {
    get: async (k) => { kvOkuma.push(k); return kv.get(k) ?? null; },
    put: async (k, v, o = {}) => { kv.set(k, v); kvEk.set(k, { metadata: o.metadata, expiration: o.expiration }); },
    delete: async (k) => { kv.delete(k); kvEk.delete(k); },
    list: async ({ prefix }) => ({
      keys: [...kv.keys()].filter((k) => k.startsWith(prefix)).map((name) => {
        const { metadata, expiration } = kvEk.get(name) || {};
        return { name, ...(metadata ? { metadata } : {}), ...(expiration ? { expiration } : {}) };
      }),
      list_complete: true,
    }),
  } };

const gonder = (u, sirr = "S") => worker.fetch(new Request("https://bot.example/telegram", {
  method: "POST", headers: { "X-Telegram-Bot-Api-Secret-Token": sirr }, body: JSON.stringify(u) }), env, {});
const mesaj = (id, text) => ({ message: { from: { id }, chat: { id }, text } });
const tik = (id, data) => ({ callback_query: { id: "q", from: { id }, data, message: { message_id: 5, chat: { id } } } });
const kontrol = (ad, kosul) => { console.log((kosul ? "✅ " : "❌ ") + ad); if (!kosul) process.exitCode = 1; };

// 1) Yanlış gizli anahtar reddedilir
kontrol("Yanlış webhook anahtarı 403", (await gonder(mesaj(111, "/start"), "yanlis")).status === 403);
// 2) Yabancı kullanıcıya cevap verilmez
giden.length = 0; await gonder(mesaj(999, "/start"));
kontrol("Yabancı kullanıcıya sessiz", giden.length === 0);
// 3) /start → menü
giden.length = 0; await gonder(mesaj(111, "/start"));
const menu = giden.find((g) => g.metod === "sendMessage");
kontrol("Menü gönderildi", menu && menu.govde.text.includes("Hangi alana"));
kontrol("Menüde Kolorektal, Öne çıkanlar ve Gündem tuşu", ["a:kolorektal", '"g"', '"h"', "📰 Gündem"].every((x) => JSON.stringify(menu.govde.reply_markup).includes(x)));
// 4) Alan seçimi → liste (mesaj yerinde düzenlenir)
giden.length = 0; await gonder(tik(111, "a:kolorektal"));
const liste = giden.find((g) => g.metod === "editMessageText");
kontrol("Alan listesi düzenlendi", !!liste);
kontrol("Liste 4096 sınırında", liste.govde.text.length <= 4096);
kontrol("En az 5 ayrıntı tuşu", liste.govde.reply_markup.inline_keyboard[0].length >= 5);
console.log("\n--- Liste önizleme ---\n" + liste.govde.text + "\n---\n");
// 5) Haftanın öne çıkanları
giden.length = 0; await gonder(tik(111, "g"));
kontrol("Öne çıkanlar ekranı", giden.some((g) => g.metod === "editMessageText" && g.govde.text.includes("öne çıkanları")));
giden.length = 0; await gonder(mesaj(111, "/onecikanlar"));
kontrol("/onecikanlar komutu", giden.some((g) => g.metod === "sendMessage" && g.govde.text.includes("öne çıkanları")));
// 5b) 📰 Gündem: bölüm menüsü → bölüm listesi
giden.length = 0; await gonder(tik(111, "h"));
const gmenu = giden.find((g) => g.metod === "editMessageText");
kontrol("Gündem menüsü", gmenu && gmenu.govde.text.includes("Gündem") && ["h:kilavuz", "h:teknoloji", "h:yerli", "h:rct"].every((x) => JSON.stringify(gmenu.govde.reply_markup).includes(x)));
giden.length = 0; await gonder(tik(111, "h:rct"));
const rct = giden.find((g) => g.metod === "editMessageText");
kontrol("RCT listesi ClinicalTrials.gov bağlantılı", rct && rct.govde.text.includes("clinicaltrials.gov/study/NCT") && rct.govde.text.length <= 4096);
kontrol("RCT listesinde ← Gündem tuşu", JSON.stringify(rct.govde.reply_markup).includes('"h"'));
console.log("\n--- Gündem önizleme ---\n" + rct.govde.text + "\n---\n");
giden.length = 0; await gonder(tik(111, "h:teknoloji"));
kontrol("Birleştirilen haberde '+2 kaynak daha'", giden.some((g) => g.govde?.text?.includes("+2 kaynak daha")));
giden.length = 0; await gonder(tik(111, "h:yerli"));
kontrol("Boş bölümde açıklama", giden.some((g) => g.govde?.text?.includes("kayda değer bir gelişme yok")));
// Çok uzun liste: HTML ortadan kesilmez, sığmayan haber dışarıda kalır
const eskiRct = gundem.bolumler.rct.ogeler;
gundem.bolumler.rct.ogeler = Array.from({ length: 12 }, (_, i) => ({ ...eskiRct[0], ozet: "Uzun <özet> ".repeat(40) + i }));
giden.length = 0; await gonder(tik(111, "h:rct"));
const uzun = giden.find((g) => g.metod === "editMessageText").govde.text;
kontrol("Uzun gündem 4096 sınırında ve bütün bloklarla", uzun.length <= 4096 && uzun.trim().endsWith("kaynağa bak.</i>") && (uzun.match(/<a /g) || []).length < 12);
gundem.bolumler.rct.ogeler = eskiRct;
giden.length = 0; await gonder(mesaj(111, "/gundem"));
kontrol("/gundem komutu gündemi açar", giden.some((g) => g.metod === "sendMessage" && g.govde.text.includes("kılavuzlar, teknoloji")));
gundemYok = true;
giden.length = 0; await gonder(tik(111, "h"));
kontrol("gundem.json yokken açıklayıcı mesaj", giden.some((g) => g.govde?.text?.includes("henüz çıkmadı")));
gundemYok = false;
// 6) Ayrıntılı özet: açık erişimli (PMC) makale → tam metin
giden.length = 0; await gonder(tik(111, "d:42778806"));
const gem = giden.find((g) => g.metod === "GEMINI");
kontrol("Gemini'ye tam metin gitti", gem && gem.tamMetin);
const detay = giden.filter((g) => g.metod === "sendMessage").map((g) => g.govde.text).join("\n");
kontrol("Detayda 'Tam metin' etiketi", detay.includes("🔓 Tam metin"));
kontrol("HTML kaçışı yapıldı", detay.includes("&lt;cümlesi&gt; &amp;"));
console.log("\n--- Detay önizleme ---\n" + detay + "\n---\n");
// 7) Aynı makale ikinci kez → önbellekten, Gemini çağrılmaz
giden.length = 0; await gonder(tik(111, "d:42778806"));
kontrol("İkinci istek önbellekten", !giden.some((g) => g.metod === "GEMINI") && giden.some((g) => g.metod === "sendMessage"));
// 8) Kapalı erişimli makale → yalnızca özet
giden.length = 0; await gonder(tik(111, "d:42776522"));
kontrol("Kapalı erişimde 'yalnızca özet' uyarısı", giden.some((g) => g.metod === "sendMessage" && g.govde.text.includes("Yalnızca özet")));
// 9) Kurulum modu
giden.length = 0; await worker.fetch(new Request("https://bot.example/telegram", { method: "POST", headers: { "X-Telegram-Bot-Api-Secret-Token": "S" }, body: JSON.stringify(mesaj(222, "/start")) }), { ...env, IZINLI_KULLANICI: "" }, {});
kontrol("Kurulum modunda numara söylenir", giden[0]?.govde.text.includes("222"));
// 10) /kurulum sayfası
const r = await worker.fetch(new Request("https://bot.example/kurulum?anahtar=K"), { ...env, KURULUM_ANAHTARI: "K" }, {});
kontrol("Kurulum sayfası çalışır", (await r.text()).includes("Kurulum tamam"));
const r2 = await worker.fetch(new Request("https://bot.example/kurulum?anahtar=S"), { ...env, KURULUM_ANAHTARI: "K" }, {});
kontrol("Kurulum WEBHOOK_SECRET ile açılmaz", r2.status === 403);
const r3 = await worker.fetch(new Request("https://bot.example/kurulum?anahtar="), env, {});
kontrol("KURULUM_ANAHTARI yoksa kurulum kapalı", r3.status === 403);
// Tırnak kaçırma: bağlantıdaki " Telegram HTML'ini bozmasın
kontrol("esc tırnakları kaçırır", esc(`a"b'c<&>`) === "a&quot;b&#39;c&lt;&amp;&gt;");

// 11) Ayrıntılı özetin altında yeni tuşlar
giden.length = 0; await gonder(tik(111, "d:42778806"));
const detayMesaj = giden.filter((g) => g.metod === "sendMessage").pop();
const tuslar = JSON.stringify(detayMesaj.govde.reply_markup);
kontrol("Detayda 👍/👎, Arşiv, İçerik, Soru tuşları", ["o:1:42778806", "o:0:42778806", "n:42778806", "i:42778806", "s:42778806"].every((x) => tuslar.includes(x)));
// 12) 👍 oy kaydı
giden.length = 0; await gonder({ callback_query: { id: "q", from: { id: 111 }, data: "o:1:42778806", message: { message_id: 9, chat: { id: 111 } } } });
kontrol("Oy KV'ye yazıldı", JSON.parse(kv.get("oy:42778806")).oy === 1);
kontrol("Tuşta seçim işaretlendi", giden.some((g) => g.metod === "editMessageReplyMarkup" && JSON.stringify(g.govde).includes("✅ 👍")));
// 13) Arşive ekle → Notion sayfası
giden.length = 0; await gonder(tik(111, "n:42778806"));
const nsayfa = giden.find((g) => g.metod === "NOTION");
kontrol("Notion Okuma Arşivi'ne sayfa açıldı", nsayfa && nsayfa.govde.parent.database_id === "arsivdb");
kontrol("Arşiv özellikleri doğru", nsayfa.govde.properties["Oyum"].select.name === "👍 Faydalı" && nsayfa.govde.properties["Kaynak"].select.name === "Tam metin" && nsayfa.govde.properties["Alan"].select.name === "Kolorektal");
kontrol("Arşiv bağlantısı gönderildi", giden.some((g) => g.metod === "sendMessage" && g.govde.text.includes("Okuma Arşivi")));
// 14) İkinci kez arşiv → tekrar sayfa açılmaz
giden.length = 0; await gonder(tik(111, "n:42778806"));
kontrol("Aynı makale iki kez arşivlenmez", !giden.some((g) => g.metod === "NOTION") && giden.some((g) => g.govde?.text?.includes("zaten arşivde")));
// 15) Arşivdeki makalede oy değişince Notion güncellenir
giden.length = 0; await gonder({ callback_query: { id: "q", from: { id: 111 }, data: "o:0:42778806", message: { message_id: 9, chat: { id: 111 } } } });
kontrol("Oy değişimi Notion'a yansıdı", giden.some((g) => g.metod === "NOTION" && g.yontem === "PATCH" && g.govde.properties["Oyum"].select.name === "👎 Değil"));
// 16) İçerik adayı → İçerik Havuzu
giden.length = 0; await gonder(tik(111, "i:42778806"));
const icerik = giden.find((g) => g.metod === "NOTION");
kontrol("İçerik Havuzu'na 'fikir' olarak eklendi", icerik && icerik.govde.parent.database_id === "icerikdb" && icerik.govde.properties["Durum"].select.name === "fikir" && icerik.govde.properties["Köken"].select.name === "Literatür botu");
// 17) Soru sor → soru modu → cevap
giden.length = 0; await gonder(tik(111, "s:42778806"));
kontrol("Soru modu açıldı", giden.some((g) => g.metod === "sendMessage" && g.govde.reply_markup?.force_reply));
giden.length = 0; await gonder(mesaj(111, "Dışlama kriterleri neydi?"));
kontrol("Soru Gemini'ye tam metinle gitti", giden.some((g) => g.metod === "GEMINI" && g.soru && g.tamMetin));
kontrol("Cevap gönderildi", giden.some((g) => g.metod === "sendMessage" && g.govde.text.includes("Dışlama kriterleri Methods")));
// 18) /iptal → normal menüye dönüş
giden.length = 0; await gonder(mesaj(111, "/iptal")); giden.length = 0; await gonder(mesaj(111, "merhaba"));
kontrol("İptalden sonra metin menüyü açar", giden.some((g) => g.metod === "sendMessage" && g.govde.text.includes("Hangi alana")));
// 19) /istatistik
giden.length = 0; await gonder(mesaj(111, "/istatistik"));
kontrol("İstatistik gösterildi", giden.some((g) => g.govde?.text?.includes("Geri bildirimlerin") && g.govde.text.includes("Tech Coloproctol")));
// 20) Geri bildirim uç noktası: anahtarsız 403, anahtarla JSON
kontrol("Geri bildirim ucu anahtarsız 403", (await worker.fetch(new Request("https://bot.example/geri-bildirim"), env, {})).status === 403);
const gb = await (await worker.fetch(new Request("https://bot.example/geri-bildirim", { headers: { "X-Bot-Anahtar": "S" } }), env, {})).json();
kontrol("Geri bildirim ucu oyları döndürür", gb.length === 1 && gb[0].dergi === "Tech Coloproctol" && gb[0].oy === 0);
// 21) Notion token yoksa uyarı
giden.length = 0; await worker.fetch(new Request("https://bot.example/telegram", { method: "POST", headers: { "X-Telegram-Bot-Api-Secret-Token": "S" }, body: JSON.stringify(tik(111, "n:42776522")) }), { ...env, NOTION_TOKEN: "" }, {});
kontrol("Notion yoksa açıklayıcı uyarı", giden.some((g) => g.metod === "answerCallbackQuery" && g.govde.text?.includes("NOTION_TOKEN")));

// 22) Gemini yoğunken Google dışı yedeğe geçilir
const eskiZamanlayici = globalThis.setTimeout;
globalThis.setTimeout = (f) => f(); // yeniden deneme beklemesini atla
geminiYogun = true;
kv.delete("detay:42776522");
giden.length = 0; await gonder(tik(111, "d:42776522"));
const gemDenenen = [...new Set(giden.filter((g) => g.metod === "GEMINI_503").map((g) => g.model))];
kontrol("Gemini 503 verince diğer Gemini modelleri beklenmeden Google dışı yedeğe geçildi", JSON.stringify(gemDenenen) === '["gemini-flash-latest"]');
kontrol("503'te aynı Gemini modeli ikinci kez denenmedi", giden.filter((g) => g.metod === "GEMINI_503").length === 1);
const groq = giden.find((g) => g.metod === "GROQ");
kontrol("Sonra Groq'a JSON modu ve şemayla gidildi", groq && groq.json === "json_object" && groq.semaVar);
kontrol("Groq yanıtıyla ayrıntılı özet gönderildi", giden.some((g) => g.metod === "sendMessage" && g.govde.text.includes("Groq özeti")));
kontrol("Kayıtta modeli tutuldu", JSON.parse(kv.get("detay:42776522")).model === "groq/openai/gpt-oss-120b");
// 23) Groq anahtarı yoksa Workers AI devreye girer
kv.delete("detay:42776522");
let aiGirdi = null;
const aiEnv = { ...env, GROQ_API_KEY: "", AI: { run: async (model, g) => { aiGirdi = { model, g }; return { response: { cevap: "Workers AI cevabı" } }; } } };
await worker.fetch(new Request("https://bot.example/telegram", { method: "POST", headers: { "X-Telegram-Bot-Api-Secret-Token": "S" }, body: JSON.stringify(tik(111, "s:42778806")) }), aiEnv, {});
giden.length = 0;
await worker.fetch(new Request("https://bot.example/telegram", { method: "POST", headers: { "X-Telegram-Bot-Api-Secret-Token": "S" }, body: JSON.stringify(mesaj(111, "Hasta sayısı?")) }), aiEnv, {});
kontrol("Workers AI'a JSON şemasıyla gidildi", aiGirdi && aiGirdi.g.response_format.type === "json_schema" && aiGirdi.g.response_format.json_schema.type === "object");
kontrol("Workers AI cevabı gönderildi", giden.some((g) => g.metod === "sendMessage" && g.govde.text.includes("Workers AI cevabı")));
// 24) Hiçbiri yanıt vermezse anlaşılır hata
kv.delete("detay:42776522");
giden.length = 0;
await worker.fetch(new Request("https://bot.example/telegram", { method: "POST", headers: { "X-Telegram-Bot-Api-Secret-Token": "S" }, body: JSON.stringify(tik(111, "d:42776522")) }), { ...env, GROQ_API_KEY: "" }, {});
kontrol("Hepsi yoğunken kullanıcıya açıklama", giden.some((g) => g.govde?.text?.includes("yanıt vermiyor")));
kontrol("Groq/Workers AI yokken tüm Gemini modelleri sırayla denendi", new Set(giden.filter((g) => g.metod === "GEMINI_503").map((g) => g.model)).size === 5);
geminiYogun = false;
globalThis.setTimeout = eskiZamanlayici;

// 24b) Gemini zaman aşımına uğrarsa (yanıtsız) Workers AI'a geçilir; Telegram işi beklemeden "ok" alır
geminiZamanAsimi = true;
kv.delete("detay:42776522"); kv.delete("kilit:42776522");
let aiBitir; const aiBekle = new Promise((ok) => { aiBitir = ok; });
const bekleyenler = [];
const yavasAiEnv = { ...env, GROQ_API_KEY: "", TELEGRAM_BEKLEME_SN: "0", AI: { run: async () => {
  await aiBekle;
  return { response: { baslik_tr: "Workers AI başlığı", tek_cumle: "Workers AI özeti", tasarim: "RCT",
    ana_bulgular: ["HR 0,8"], sinirliliklar: ["Tek merkez"], pratige_etkisi: "Sınırlı" } };
} } };
giden.length = 0;
const yanit = await worker.fetch(new Request("https://bot.example/telegram", { method: "POST",
  headers: { "X-Telegram-Bot-Api-Secret-Token": "S" }, body: JSON.stringify(tik(111, "d:42776522")) }),
  yavasAiEnv, { waitUntil: (p) => bekleyenler.push(p) });
kontrol("/telegram işi beklemeden 'ok' döndü", yanit.status === 200 && (await yanit.text()) === "ok" &&
  bekleyenler.length === 1 && !giden.some((g) => g.metod === "sendMessage"));
aiBitir(); await Promise.all(bekleyenler);
const zamanAsimlari = giden.filter((g) => g.metod === "GEMINI_ZAMAN_ASIMI");
kontrol("Gemini çağrısı süre sınırıyla (signal) yapıldı", zamanAsimlari.length > 0 && zamanAsimlari.every((g) => g.sinyal));
kontrol("Zaman aşımında diğer Gemini modelleri beklenmeden Workers AI'a geçildi", zamanAsimlari.length === 1);
kontrol("Arka plandaki iş Workers AI özetini gönderdi", giden.some((g) => g.metod === "sendMessage" && g.govde.text.includes("Workers AI özeti")));
geminiZamanAsimi = false;
// Kısa işler (menü) beklenir: Telegram'a dönmeden önce bitmiş olur
giden.length = 0; bekleyenler.length = 0;
await worker.fetch(new Request("https://bot.example/telegram", { method: "POST",
  headers: { "X-Telegram-Bot-Api-Secret-Token": "S" }, body: JSON.stringify(mesaj(111, "/start")) }),
  { ...env, TELEGRAM_BEKLEME_SN: "5" }, { waitUntil: (p) => bekleyenler.push(p) });
kontrol("Kısa iş yanıttan önce bitti", giden.some((g) => g.metod === "sendMessage" && g.govde.text.includes("Hangi alana")));
// TELEGRAM_BEKLEME_SN 0–25 aralığına sıkıştırılır; sayı değilse 20
kontrol("TELEGRAM_BEKLEME_SN sınırları", telegramBekleme({}) === 20000 && telegramBekleme({ TELEGRAM_BEKLEME_SN: "abc" }) === 20000 &&
  telegramBekleme({ TELEGRAM_BEKLEME_SN: "99" }) === 25000 && telegramBekleme({ TELEGRAM_BEKLEME_SN: "-3" }) === 0 &&
  telegramBekleme({ TELEGRAM_BEKLEME_SN: "7" }) === 7000);

// 24c) En kötü durum: tam metin kaynakları yanıtsız + Gemini zaman aşımı + Workers AI yanıtsız.
// Süre isteğin başından sayılır; kullanıcı ~50 sn içinde (Telegram 20 sn + waitUntil 30 sn) mesaj alır.
const eskiDetay = kv.get("detay:42778806");
kv.delete("detay:42778806"); kv.delete("kilit:42778806");
yavasKaynak = true; geminiZamanAsimi = true; saatKaydi = 0; bekleyenler.length = 0;
const enKotuEnv = { ...env, GROQ_API_KEY: "", AI: { run: async () => { saatKaydi += sonSure; throw zamanAsimiHatasi(); } } };
const t0 = Date.now();
giden.length = 0;
await worker.fetch(new Request("https://bot.example/telegram", { method: "POST",
  headers: { "X-Telegram-Bot-Api-Secret-Token": "S" }, body: JSON.stringify(tik(111, "d:42778806")) }),
  enKotuEnv, { waitUntil: (p) => bekleyenler.push(p) });
await Promise.all(bekleyenler);
const kaynakIstekleri = giden.filter((g) => g.metod === "KAYNAK_YAVAS");
kontrol("Tam metin kaynakları süre sınırıyla (≤5 sn) istendi", kaynakIstekleri.length === 2 && kaynakIstekleri.every((g) => g.sinyal && g.sure <= 5000));
const hataMesaji = giden.find((g) => g.metod === "sendMessage" && g.govde.text.includes("yanıt vermiyor"));
kontrol("En kötü durumda kullanıcıya 'yanıt vermiyor' mesajı gitti", !!hataMesaji);
kontrol("Mesaj isteğin başından ≤50 sn içinde gitti", hataMesaji && hataMesaji.t - t0 <= 50000);
console.log(`   (sahte saatle mesaj ${hataMesaji ? Math.round((hataMesaji.t - t0) / 1000) : "?"} sn'de gitti)`);
kontrol("En kötü durumda tek Gemini denemesi", giden.filter((g) => g.metod === "GEMINI_ZAMAN_ASIMI").length === 1);
kontrol("Kilit kaldırıldı (yeniden denenebilir)", !kv.has("kilit:42778806"));
yavasKaynak = false; geminiZamanAsimi = false; saatKaydi = 0;
// 24d) 📌 Arşive ekle yolunda yapay zekâ hata verirse kilit kalkar (önceden 2 dk kalıyordu)
geminiYogun = true;
kv.delete("detay:42776522"); kv.delete("kilit:42776522"); kv.delete("notion:42776522");
giden.length = 0;
await worker.fetch(new Request("https://bot.example/telegram", { method: "POST", headers: { "X-Telegram-Bot-Api-Secret-Token": "S" },
  body: JSON.stringify(tik(111, "n:42776522")) }), { ...env, GROQ_API_KEY: "" }, {});
kontrol("Arşive eklemede hata olunca kullanıcıya bildirildi", giden.some((g) => g.metod === "sendMessage" && g.govde.text.includes("Arşive ekleme yapılamadı")));
kontrol("Arşive eklemede hata olunca kilit kaldırıldı", !kv.has("kilit:42776522"));
geminiYogun = false;
// Aynı makale zaten hazırlanıyorsa sessiz kalınmaz
kv.set("kilit:42776522", "1");
giden.length = 0; await gonder(tik(111, "d:42776522"));
kontrol("Hazırlanan makaleye tekrar basınca açıklama gitti", giden.some((g) => g.metod === "sendMessage" && g.govde.text.includes("şu an hazırlanıyor")) &&
  !giden.some((g) => g.metod.startsWith("GEMINI") || g.metod === "GROQ"));
giden.length = 0; await gonder(tik(111, "n:42776522"));
kontrol("Hazırlanırken Arşive ekle de açıklama verdi", giden.some((g) => g.metod === "sendMessage" && g.govde.text.includes("şu an hazırlanıyor")) &&
  !giden.some((g) => g.metod === "NOTION"));
kv.delete("kilit:42776522");
// Soru-cevap: ayrıntılı özet yoksa yapay zekâ ikinci kez çağrılmaz, kullanıcı yönlendirilir
await gonder(tik(111, "s:42778806"));
giden.length = 0; await gonder(mesaj(111, "Hasta sayısı?"));
kontrol("Özet yokken soru yapay zekâsız yönlendirildi", !giden.some((g) => g.metod.startsWith("GEMINI") || g.metod === "GROQ") &&
  giden.some((g) => g.metod === "sendMessage" && g.govde.text.includes("Önce 📄")));
kv.delete("soru:111");
if (eskiDetay) kv.set("detay:42778806", eskiDetay);

// 25) Pazartesi hazırlanan ayrıntılı özet yapay zekâ çağırmadan gelir
const hazirPmid = hafta.alanlar.kolorektal.makaleler.map((m) => m.pmid)
  .find((p) => !["42778806", "42776522"].includes(p));
detayDosyasi = { hazirlanma: "2026-09-29", detaylar: { [hazirPmid]: {
  d: { baslik_tr: "Hazır başlık", tek_cumle: "Pazartesi hazırlanan özet", tasarim: "RCT",
    ana_bulgular: ["OR 0,5"], sinirliliklar: ["Kısa izlem"], pratige_etkisi: "Orta" },
  tam: true, model: "gemini-flash-latest" } } };
giden.length = 0; await gonder(tik(111, `d:${hazirPmid}`));
kontrol("Hazır özet yapay zekâsız gönderildi", !giden.some((g) => ["GEMINI", "GEMINI_503", "GROQ"].includes(g.metod)) &&
  giden.some((g) => g.metod === "sendMessage" && g.govde.text.includes("Pazartesi hazırlanan özet") && g.govde.text.includes("🔓 Tam metin")));
kontrol("Hazır özet KV'ye kopyalandı (makale bilgisiyle)", JSON.parse(kv.get(`detay:${hazirPmid}`)).m.pmid === hazirPmid);
detayDosyasi = null;

// 26) Uydurma sayı denetimi (motor/denetim.py ile aynı sonuçlar)
const KAYNAK = "In this RCT of 1,250 patients, leak rate was 4.8% vs 13.50% (RR 0.35; 95% CI 0.12-0.98; P = .047). Median follow-up 24 months.";
kontrol("Sayı denetimi: biçim farkları kabul", sayiDenetimi("1.250 hastalık RCT'de kaçak %4,8'e karşı %13,5 (RR 0,35; %95 CI 0,12-0,98; p=0,047); 24 ay izlem, 3 kol.", KAYNAK).length === 0);
kontrol("Sayı denetimi: binlik ayırıcısız", sayiDenetimi("1250 hasta", KAYNAK).length === 0);
kontrol("Sayı denetimi: uydurmalar bulunur", JSON.stringify(sayiDenetimi("HR 0,72 bulundu; %13,5 ve 1.300 hasta; NNT 12.", KAYNAK)) === '["0,72","1.300","12"]');
kontrol("Sayı denetimi: yazıyla sayı ve boşluklu binlik", sayiDenetimi("36 hasta, 17 çalışma, 53562 €, 90", "Thirty-six patients and Seventeen studies; cost €53 562 vs ninety.").length === 0);
// 27) Uyarılı özetler listede ⚠️ ile işaretlenir
hafta.alanlar.kolorektal.makaleler[0].sayi_uyarisi = ["0,7"];
giden.length = 0; await gonder(tik(111, "a:kolorektal"));
const uyariliListe = giden.find((g) => g.metod === "editMessageText").govde.text;
kontrol("Listede ⚠️ işareti ve açıklama", uyariliListe.includes(" ⚠️\n") && uyariliListe.includes("kaynak metinde bulunamadı"));
delete hafta.alanlar.kolorektal.makaleler[0].sayi_uyarisi;
// 28) Anlık üretilen ayrıntılı özette uydurma sayı uyarısı
geminiYogun = true; globalThis.setTimeout = (f) => f();
kv.delete("detay:42776522");
giden.length = 0; await gonder(tik(111, "d:42776522"));
const uyariliDetay = giden.filter((g) => g.metod === "sendMessage").map((g) => g.govde.text).join("\n");
kontrol("Ayrıntılı özette doğrulanamayan sayı uyarısı", uyariliDetay.includes("Şu sayılar kaynak metinde bulunamadı") && JSON.parse(kv.get("detay:42776522")).sayi_uyarisi?.length > 0);
geminiYogun = false; globalThis.setTimeout = eskiZamanlayici;

// 29) Yedek model kullanıldıysa menüde not, ayrıntılı özette model adı
hafta.ana_model = "gemini-flash-latest";
hafta.model_kullanimi = { "gemini-flash-latest": 20, "groq/openai/gpt-oss-120b": 8 };
giden.length = 0; await gonder(mesaj(111, "/start"));
const yedekMenu = giden.find((g) => g.metod === "sendMessage").govde.text;
kontrol("Menüde yedek model notu", yedekMenu.includes("yedek modelle") && yedekMenu.includes("groq/openai/gpt-oss-120b (8 istek)") && !yedekMenu.includes("gemini-flash-latest (20"));
hafta.model_kullanimi = { "gemini-flash-latest": 28 };
giden.length = 0; await gonder(mesaj(111, "/start"));
kontrol("Yedek yoksa not yok", !giden.find((g) => g.metod === "sendMessage").govde.text.includes("yedek modelle"));
delete hafta.ana_model; delete hafta.model_kullanimi;
giden.length = 0; await gonder(tik(111, "d:42776522"));
kontrol("Ayrıntılı özette model adı", giden.some((g) => g.metod === "sendMessage" && g.govde.text.includes("Yapay zekâ özetidir (groq/openai/gpt-oss-120b)")));
kontrol("Sayı denetimi: %95 CI kalıbı denetlenmez", JSON.stringify(sayiDenetimi("%95 CI belirtilmemiş; 95% CI ve %95 güven aralığı da yok. Ama %95 başarı.", "no numbers here")) === '["95"]');

// 30) 🎓 YÖK Tez satırı: blok, ayrıntı tuşu, PubMed'siz ayrıntılı özet
giden.length = 0; await gonder(tik(111, "a:kolorektal"));
const tezListe = giden.find((g) => g.metod === "editMessageText").govde;
kontrol("Listede 🎓 YÖK Tez bloğu (Tez No ve Ulusal Tez Merkezi bağlantısı)", tezListe.text.includes("🎓 <b>YÖK Tez'den</b>") && tezListe.text.includes("Tez No 1028802") && tezListe.text.includes("tez.yok.gov.tr"));
kontrol("Tezli liste 4096 sınırında", tezListe.text.length <= 4096);
kontrol("📄 🎓 ayrıntı tuşu", JSON.stringify(tezListe.reply_markup).includes("d:tez1028802"));
giden.length = 0; await gonder(tik(111, "d:tez1028802"));
const tezGem = giden.find((g) => g.metod === "GEMINI");
const tezDetay = giden.filter((g) => g.metod === "sendMessage").map((g) => g.govde.text).join("\n");
kontrol("Tez ayrıntısı PubMed'e gitmeden üretildi", tezGem && !tezDetay.includes("pubmed.ncbi") && tezDetay.includes("Ulusal Tez Merkezi (Tez No 1028802)") && tezDetay.includes("Danışman: PROF. DR. ÖRNEK DANIŞMAN"));
giden.length = 0; await gonder(tik(111, "d:tez999"));
kontrol("Listede olmayan tez için açıklama", giden.some((g) => g.govde?.text?.includes("artık haftanın listesinde değil")));
// 31) Çok uzun alan listesi: HTML bozulmadan sığdırılır
const eskiMakaleler = hafta.alanlar.kolorektal.makaleler;
hafta.alanlar.kolorektal.makaleler = eskiMakaleler.map((m) => ({ ...m, kisa_ozet: "Uzun & <özet> metni ".repeat(60) }));
giden.length = 0; await gonder(tik(111, "a:kolorektal"));
const sigan = giden.find((g) => g.metod === "editMessageText").govde.text;
const acik = (sigan.match(/<(b|i|a)\b/g) || []).length, kapali = (sigan.match(/<\/(b|i|a)>/g) || []).length;
kontrol("Uzun liste 4096 sınırında, etiketler dengeli, yarım &-varlığı yok", sigan.length <= 4096 && acik === kapali && !/&[#\w]*…/.test(sigan));
hafta.alanlar.kolorektal.makaleler = eskiMakaleler;

// 32) Veri dosyaları Worker belleğinde 5 dakika tutulur (her tuşta yeniden indirilmez)
{
  const envOnbellek = { ...env, VERI_ONBELLEK_SN: "300" };
  const gonderO = (u) => worker.fetch(new Request("https://bot.example/telegram", {
    method: "POST", headers: { "X-Telegram-Bot-Api-Secret-Token": "S" }, body: JSON.stringify(u) }), envOnbellek, {});
  const asilFetch = globalThis.fetch;
  let haftaIndirme = 0;
  globalThis.fetch = (url, opt) => { if (String(url).endsWith("hafta.json")) haftaIndirme++; return asilFetch(url, opt); };
  veriOnbellegi.clear();
  await gonderO(tik(111, "m")); await gonderO(tik(111, "a:kolorektal")); await gonderO(mesaj(111, "/start"));
  kontrol("hafta.json üç ekranda bir kez indirildi", haftaIndirme === 1);
  const eski = veriOnbellegi.get(env.VERI_URL); eski.zaman -= 301 * 1000; // süre doldu
  giden.length = 0; await gonderO(tik(111, "m"));
  kontrol("Süre dolunca yeniden indirildi", haftaIndirme === 2 && giden.some((g) => g.metod === "editMessageText"));
  gundemYok = true; veriOnbellegi.clear();
  giden.length = 0; await gonderO(tik(111, "h")); await gonderO(tik(111, "h"));
  kontrol("gundem.json yokken (404) de açıklayıcı mesaj, önbellekli", giden.filter((g) => g.govde?.text?.includes("henüz çıkmadı")).length === 2);
  gundemYok = false; veriOnbellegi.clear();
  globalThis.fetch = asilFetch;
}

// 33) Oylar metadata'da: /istatistik ve /geri-bildirim her oy için ayrı KV okuması yapmaz
{
  giden.length = 0; await gonder(tik(111, "o:0:42776522"));
  kontrol("Yeni oy metadata'yla yazıldı", kvEk.get("oy:42776522")?.metadata?.oy === 0);
  // Metadata'sız eski oy (bu değişiklikten önce yazılmış)
  const eskiSure = Math.floor(Date.now() / 1000) + 3600;
  kv.set("oy:11111111", JSON.stringify({ oy: 1, dergi: "Eski Dergi", tip: "rct", alan: "Kolorektal", tarih: "2026-09-01" }));
  kvEk.set("oy:11111111", { expiration: eskiSure });
  kvOkuma.length = 0; giden.length = 0; await gonder(mesaj(111, "/istatistik"));
  const ist = giden.find((g) => g.metod === "sendMessage")?.govde.text || "";
  kontrol("Eski oy sayıldı ve bir kez okundu", ist.includes("Eski Dergi") && kvOkuma.filter((k) => k.startsWith("oy:")).join() === "oy:11111111");
  kontrol("Eski oy metadata'yla, aynı son kullanma tarihiyle yeniden yazıldı",
    kvEk.get("oy:11111111")?.metadata?.dergi === "Eski Dergi" && kvEk.get("oy:11111111")?.expiration === eskiSure);
  kvOkuma.length = 0;
  const gb2 = await (await worker.fetch(new Request("https://bot.example/geri-bildirim", { headers: { "X-Bot-Anahtar": "S" } }), env, {})).json();
  kontrol("Geri bildirim ucu KV'yi tek tek okumadan tüm oyları verdi",
    !kvOkuma.some((k) => k.startsWith("oy:")) && gb2.length >= 3 && gb2.some((o) => o.pmid === "11111111" && o.dergi === "Eski Dergi"));
  kv.delete("oy:11111111"); kvEk.delete("oy:11111111");
}

// 34) Dolaylı ilgi: gösterilen ve açılan makaleler, /git yönlendirmesi, /ilgi ucu
{
  for (const k of [...kv.keys()]) if (k.startsWith("ilgi:")) { kv.delete(k); kvEk.delete(k); }
  giden.length = 0; await gonder(tik(111, "a:kolorektal"));
  const ekran = giden.find((g) => g.metod === "editMessageText" || g.metod === "sendMessage")?.govde.text || "";
  kontrol("Listedeki PubMed bağlantısı Worker'dan geçiyor", ekran.includes('href="https://bot.example/git/42776522"'));
  const gorulen = [...kv.keys()].filter((k) => k.startsWith("ilgi:")).sort();
  kontrol("Alan ekranındaki 5 makale gösterildi olarak kaydedildi (Türk dergisi hariç)",
    gorulen.length === 5 && !gorulen.includes("ilgi:42671374") && kvEk.get("ilgi:42803164")?.metadata?.dergi === "Colorectal Dis");
  const yazilan = () => [...kvEk.keys()].filter((k) => k.startsWith("ilgi:")).length;
  const once = JSON.stringify([...kv.entries()].filter(([k]) => k.startsWith("ilgi:")));
  await gonder(tik(111, "a:kolorektal"));
  kontrol("Aynı ekranı yeniden açmak kayıtları değiştirmiyor",
    once === JSON.stringify([...kv.entries()].filter(([k]) => k.startsWith("ilgi:"))) && yazilan() === 5);

  const r = await worker.fetch(new Request("https://bot.example/git/42803164", { headers: { "user-agent": "Mozilla/5.0" } }), env, {});
  kontrol("/git PubMed'e yönlendiriyor ve açıldı olarak kaydediyor",
    r.status === 302 && r.headers.get("location") === "https://pubmed.ncbi.nlm.nih.gov/42803164/" && kvEk.get("ilgi:42803164")?.metadata?.p === 1);
  await worker.fetch(new Request("https://bot.example/git/42791407", { headers: { "user-agent": "TelegramBot (like TwitterBot)" } }), env, {});
  kontrol("Bağlantı önizleyicisi tıklama sayılmıyor", !kvEk.get("ilgi:42791407")?.metadata?.p);
  const r2 = await worker.fetch(new Request("https://bot.example/git/99999999"), env, {});
  kontrol("Listede olmayan PMID yönlendirilir ama kaydedilmez", r2.status === 302 && !kv.has("ilgi:99999999"));

  await gonder(tik(111, "d:42778806"));
  kontrol("Ayrıntılı özet açılınca kaydedildi", kvEk.get("ilgi:42778806")?.metadata?.d === 1);

  kontrol("İlgi ucu anahtarsız 403", (await worker.fetch(new Request("https://bot.example/ilgi"), env, {})).status === 403);
  const il = await (await worker.fetch(new Request("https://bot.example/ilgi", { headers: { "X-Bot-Anahtar": "S" } }), env, {})).json();
  kontrol("İlgi ucu tüm kayıtları veriyor",
    il.length === 5 && il.filter((i) => i.p || i.d).length === 2 && il.every((i) => i.g && i.dergi && i.tip));
  giden.length = 0; await gonder(mesaj(111, "/istatistik"));
  kontrol("/istatistik görülen/açılan sayısını gösteriyor",
    (giden.find((g) => g.metod === "sendMessage")?.govde.text || "").includes("5 makale gördün, 2 tanesini açtın"));
}

// 35) 🌍 Dünya brifingi: menü tuşu, /dunya, bölüm ekranı, dosya henüz yoksa
{
  const ekranMetni = () => giden.filter((g) => g.metod === "editMessageText" || g.metod === "sendMessage").pop()?.govde || {};
  giden.length = 0; await gonder(mesaj(111, "/start"));
  kontrol("Ana menüde 🌍 Dünya brifingi tuşu", JSON.stringify(ekranMetni().reply_markup || {}).includes('"callback_data":"w"'));
  giden.length = 0; await gonder(mesaj(111, "/dunya"));
  const b = ekranMetni();
  kontrol("/dunya brifingi gösteriyor (giriş, ana başlıklar, kaynak bağlantıları)",
    b.text.includes("Dünya brifingi") && b.text.includes("1. ABD&#39;de Medicare") &&
    b.text.includes('href="https://www.sixthtone.com/ornek-2">Sixth Tone</a>, <a href="https://www.scmp.com/ornek-3">SCMP Çin</a>'));
  kontrol("Brifingte HTML kaçışı ve sayı uyarısı", b.text.includes("&lt;yaşlı&gt;") && b.text.includes("ornek-1?a=1&amp;b=2") && b.text.includes("⚠️"));
  const tuslar = JSON.stringify(b.reply_markup);
  kontrol("Bölüm tuşları haber sayısıyla", tuslar.includes("👥 Toplum & sosyoloji (1)") && tuslar.includes('"w:toplum"'));
  giden.length = 0; await gonder(tik(111, "w:toplum"));
  const t = ekranMetni().text || "";
  kontrol("Bölüm ekranı bölge bayrağıyla", t.includes("🇨🇳 Çin evde yaşlı bakımı") && t.includes("Sixth Tone"));
  giden.length = 0; await gonder(tik(111, "w:tip_teknoloji"));
  kontrol("Boş bölümde açıklayıcı not", (ekranMetni().text || "").includes("kayda değer bir gelişme yok"));
  dunyaYok = true; veriOnbellegi.clear();
  giden.length = 0; await gonder(tik(111, "w"));
  kontrol("dunya.json yokken açıklayıcı mesaj", (ekranMetni().text || "").includes("ilki henüz çıkmadı"));
  dunyaYok = false; veriOnbellegi.clear();
}
