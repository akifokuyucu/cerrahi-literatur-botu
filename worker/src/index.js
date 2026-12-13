/**
 * Cerrahi Literatür Botu — Telegram botu (Cloudflare Worker)
 *
 * Ayarlar (Cloudflare panelinde "Variables and Secrets"):
 *   TELEGRAM_TOKEN     (gizli) BotFather'ın verdiği token
 *   GEMINI_API_KEY     (gizli) Google AI Studio anahtarı
 *   WEBHOOK_SECRET     (gizli) Kendi uydurduğun uzun rastgele bir parola
 *   VERI_URL           hafta.json'un GitHub "raw" adresi
 *   GUNDEM_URL         (isteğe bağlı) gundem.json adresi; boşsa VERI_URL'in yanındaki dosya
 *   IZINLI_KULLANICI   Telegram kullanıcı numaran (boşsa bot numaranı söyler)
 *   GEMINI_MODEL       (isteğe bağlı) varsayılan: gemini-flash-latest
 *   GROQ_API_KEY       (gizli, isteğe bağlı) Gemini yoğunken ücretsiz yedek
 *   GROQ_MODEL         (isteğe bağlı) varsayılan: openai/gpt-oss-120b (ücretsiz planda)
 *   NOTION_TOKEN       (gizli, isteğe bağlı) Notion entegrasyon anahtarı
 *   NOTION_ARSIV_DB    Okuma Arşivi veritabanı kimliği
 *   NOTION_ICERIK_DB   İçerik Havuzu veritabanı kimliği
 * Bağlantı (Binding):
 *   ONBELLEK           KV alanı — ayrıntılı özetler, oylar, arşiv kayıtları
 *   AI                 Workers AI — Gemini yoğunken ücretsiz yedek (günde 10.000 neuron)
 *   TELEGRAM_BEKLEME_SN (isteğe bağlı) Telegram'a "ok" dönmeden en çok kaç sn beklenir; varsayılan 20
 */

const TG = (env, metod) => `https://api.telegram.org/bot${env.TELEGRAM_TOKEN}/${metod}`;
const SINIR = 4000; // Telegram mesaj sınırı 4096

// ---------------------------------------------------------------- yardımcılar
// Tırnaklar da kaçırılır: href="..." içindeki bir " Telegram'ın HTML ayrıştırmasını bozar, mesaj hiç gitmez
const esc = (s) =>
  String(s ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;").replace(/'/g, "&#39;");

async function tg(env, metod, govde) {
  const r = await fetch(TG(env, metod), {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(govde),
  });
  const j = await r.json().catch(() => ({}));
  if (!j.ok && !String(j.description || "").includes("message is not modified")) {
    console.log("Telegram hatası", metod, j.description);
  }
  return j;
}

function parcala(metin) {
  // Uzun mesajları paragraf sınırlarından böler
  const parcalar = [];
  let simdiki = "";
  for (const p of metin.split("\n\n")) {
    if ((simdiki + "\n\n" + p).length > SINIR && simdiki) {
      parcalar.push(simdiki);
      simdiki = p;
    } else {
      simdiki = simdiki ? simdiki + "\n\n" + p : p;
    }
  }
  if (simdiki) parcalar.push(simdiki);
  return parcalar;
}

// Veri dosyaları Worker belleğinde de tutulur: her tuşta ~260 KB'lık hafta.json'u yeniden indirip
// ayrıştırmamak için. Süre Cloudflare önbelleğiyle (cacheTtl) aynı, yani güncellik değişmez.
// Dönen nesne istekler arasında paylaşılır: değiştirilmemeli (kopyası alınmalı).
const veriOnbellegi = new Map();

async function veriGetir(env, url, ad, yoksaNull) {
  const sure = Number(env.VERI_ONBELLEK_SN ?? 300) * 1000;
  const kayit = veriOnbellegi.get(url);
  if (kayit && Date.now() - kayit.zaman < sure) return kayit.veri;
  const r = await fetch(url, { cf: { cacheTtl: 300 } });
  let veri = null;
  if (r.ok) veri = await r.json();
  else if (!(yoksaNull && r.status === 404)) throw new Error(`${ad} okunamadı: ${r.status}`);
  veriOnbellegi.set(url, { zaman: Date.now(), veri });
  return veri;
}

const haftaVerisi = (env) => veriGetir(env, env.VERI_URL, "hafta.json", false);

// 📰 Gündem (perşembe hazırlanır). İlk hazırlıktan önce dosya yoksa null.
const gundemVerisi = (env) =>
  veriGetir(env, env.GUNDEM_URL || env.VERI_URL.replace(/hafta\.json$/, "gundem.json"), "gundem.json", true);

// 🌍 Dünya brifingi (cumartesi hazırlanır, motor/dunya.py). İlk hazırlıktan önce dosya yoksa null.
const dunyaVerisi = (env) =>
  veriGetir(env, env.VERI_URL.replace(/hafta\.json$/, "dunya.json"), "dunya.json", true);

// Pazartesi önceden hazırlanan ayrıntılı özetler (motor/detay.py). Yoksa null.
async function detayVerisi(env) {
  try {
    return await veriGetir(env, env.VERI_URL.replace(/hafta\.json$/, "detay.json"), "detay.json", true);
  } catch (e) {
    console.log("detay.json okunamadı", e.message);
    return null;
  }
}

function makaleBul(veri, pmid) {
  for (const a of Object.values(veri.alanlar || {})) {
    for (const m of [...a.makaleler, a.turk, a.tez]) if (m && m.pmid === pmid) return { ...m, alan: a.ad };
  }
  return null;
}

const pubmedLink = (pmid) => `https://pubmed.ncbi.nlm.nih.gov/${pmid}/`;
// Listedeki PubMed bağlantıları Worker'dan geçer (/git/<pmid>): hangi makalenin açıldığı
// dolaylı geri bildirim olarak sayılır. KOK her istekte Worker'ın kendi adresine ayarlanır.
let KOK = "";
const izliLink = (pmid) => (KOK && /^\d{1,9}$/.test(pmid) ? `${KOK}/git/${pmid}` : pubmedLink(pmid));

// Bu hafta yedek modele geçildiyse kısa not (hafta.json / gundem.json)
function modelNotu(v) {
  const yedek = Object.entries(v?.model_kullanimi || {}).filter(([m]) => m !== v.ana_model);
  if (!yedek.length) return "";
  return `\n\n<i>🤖 Bu hafta bazı özetler yedek modelle hazırlandı: ` +
    `${yedek.map(([m, n]) => `${esc(m)} (${n} istek)`).join(", ")}.</i>`;
}

// ------------------------------------------------------------------ ekranlar
function menuEkrani(veri) {
  const metin =
    `🩺 <b>Cerrahi Literatür</b>\n${esc(veri.hafta)}\n\nHangi alana bakalım?` + modelNotu(veri);
  const tuslar = Object.entries(veri.alanlar).map(([kod, a]) => ({
    text: a.ad, callback_data: `a:${kod}`,
  }));
  const satirlar = [];
  for (let i = 0; i < tuslar.length; i += 2) satirlar.push(tuslar.slice(i, i + 2));
  satirlar.push([
    { text: "🔥 Haftanın öne çıkanları", callback_data: "g" },
    { text: "📰 Gündem", callback_data: "h" },
  ]);
  satirlar.push([{ text: "🌍 Dünya brifingi", callback_data: "w" }]);
  return { metin, klavye: satirlar };
}

function makaleBlogu(no, m, ekEtiket = "") {
  const baslik = m.baslik_tr || m.baslik;
  const acik = m.pmc ? " · 🔓 tam metin açık" : "";
  const editoryal = m.editoryal ? " · 💬 editoryal eşlik ediyor" : "";
  const nct = /^NCT\d{8}$/.test(m.nct || "")
    ? ` · <a href="https://clinicaltrials.gov/study/${m.nct}">${m.nct}</a>` : "";
  return (
    `<b>${no}. ${esc(m.tip_etiketi)} · ${esc(m.dergi)}</b>${ekEtiket}\n` +
    `<i>${esc(baslik)}</i>\n` +
    (m.kisa_ozet ? `${esc(m.kisa_ozet)}${m.sayi_uyarisi ? " ⚠️" : ""}\n` : "") +
    `<a href="${izliLink(m.pmid)}">PubMed</a>${acik}${nct}${editoryal}`
  );
}

// Listede ⚠️ işaretli özet varsa altta tek satırlık açıklama
const uyariNotu = (ogeler) => ogeler.some((o) => o?.sayi_uyarisi)
  ? "\n<i>⚠️ Özetteki bazı sayılar kaynak metinde bulunamadı; teyit et.</i>" : "";

function sigdir(bloklar, bas, son) {
  // Sınır aşılırsa önce kısa özetler giderek kısaltılır; yine sığmazsa sondaki
  // bloklar bütün olarak çıkarılır (metni kesmek HTML etiketini bozabilir)
  const birlestir = (b) => [bas, ...b, son].filter(Boolean).join("\n\n");
  if (birlestir(bloklar).length <= SINIR) return birlestir(bloklar);
  for (const n of [220, 150, 90]) {
    const kisa = bloklar.map((b) => b.replace(new RegExp(`\\n([^<\\n][^\\n]{${n}})[^\\n]+\\n`), (_, ilk) =>
      "\n" + ilk.replace(/&[#\w]*$/, "") + "…\n")); // yarım HTML varlığı (&lt) kalmasın
    if (birlestir(kisa).length <= SINIR) return birlestir(kisa);
    bloklar = kisa;
  }
  while (bloklar.length > 1 && birlestir(bloklar).length > SINIR) bloklar = bloklar.slice(0, -1);
  return birlestir(bloklar);
}

// 🎓 YÖK Ulusal Tez Merkezi satırı (motor/yoktez.py). Tezlerin herkese açık
// sayfası yok: Tez No ve arama sayfası bağlantısı verilir.
function tezBlogu(t) {
  return (
    "─────────────\n" +
    `🎓 <b>YÖK Tez'den</b> · ${esc(t.tip_etiketi)}\n` +
    `<i>${esc(t.baslik)}</i>\n` +
    (t.kisa_ozet ? `${esc(t.kisa_ozet)}${t.sayi_uyarisi ? " ⚠️" : ""}\n` : "") +
    `${esc(t.universite)}${t.yil ? " · " + esc(t.yil) : ""} · ` +
    `<a href="${esc(t.url)}">Ulusal Tez Merkezi</a> (Tez No ${esc(t.tez_no)})`
  );
}

// Makale ya da tezin kaynak bağlantısı: {url, ad}
const kaynakBag = (m) => m.tez_no
  ? { url: m.url || YOKTEZ_ARAMA, ad: `Ulusal Tez Merkezi (Tez No ${m.tez_no})` }
  : { url: pubmedLink(m.pmid), ad: "PubMed" };
const YOKTEZ_ARAMA = "https://tez.yok.gov.tr/UlusalTezMerkezi/tarama.jsp";

function alanEkrani(veri, kod) {
  const a = veri.alanlar[kod];
  if (!a) return { metin: "Bu alan bu hafta hazırlanamadı.", klavye: [[geriTusu]] };
  const bas =
    `<b>${esc(a.ad)}</b> — bu haftanın öne çıkanları\n` +
    `${esc(veri.hafta)} · ${a.taranan} makale tarandı`;
  const bloklar = a.makaleler.map((m, i) =>
    // yz_puani: yapay zekânın alan uyumu ve pratiğe etkisi katkısı (sıralamaya dahil)
    makaleBlogu(i + 1, m, ` · ${m.toplam + (m.yz_puani || 0)} puan`));
  let not = "";
  if (a.makaleler.length === 0) not = "Bu hafta bu alanda öne çıkan çalışma yok.";
  else if (a.makaleler.length < 5)
    not = `Bu hafta bu alanda ${a.makaleler.length} güçlü çalışma var.`;
  if (not) bloklar.push(`<i>${not}</i>`);
  if (a.turk) {
    bloklar.push(
      "─────────────\n" +
        `🇹🇷 <b>Turkish J Surg'dan</b> · ${esc(a.turk.tip_etiketi)}\n` +
        `<i>${esc(a.turk.baslik_tr || a.turk.baslik)}</i>\n` +
        (a.turk.kisa_ozet ? `${esc(a.turk.kisa_ozet)}${a.turk.sayi_uyarisi ? " ⚠️" : ""}\n` : "") +
        `<a href="${pubmedLink(a.turk.pmid)}">PubMed</a> · 🔓 tam metin açık`
    );
  }
  if (a.tez) bloklar.push(tezBlogu(a.tez));
  const son = (a.makaleler.length || a.turk || a.tez ? "📄 Ayrıntılı özet için numaraya bas." : "") +
    uyariNotu([...a.makaleler, a.turk, a.tez]);
  const detay = a.makaleler.map((m, i) => ({ text: `📄 ${i + 1}`, callback_data: `d:${m.pmid}` }));
  if (a.turk) detay.push({ text: "📄 🇹🇷", callback_data: `d:${a.turk.pmid}` });
  if (a.tez) detay.push({ text: "📄 🎓", callback_data: `d:${a.tez.pmid}` });
  const klavye = [];
  if (detay.length) klavye.push(detay);
  klavye.push([geriTusu]);
  return { metin: sigdir(bloklar, bas, son), klavye };
}

function oneCikanlarEkrani(veri) {
  const bas = `🔥 <b>Haftanın öne çıkanları</b>\n${esc(veri.hafta)} · tüm alanlardan en yüksek puanlılar`;
  const bloklar = (veri.gundem || []).map((m, i) =>
    makaleBlogu(i + 1, m, ` · ${esc(m.alan)}`));
  const detay = (veri.gundem || []).map((m, i) => ({ text: `📄 ${i + 1}`, callback_data: `d:${m.pmid}` }));
  return {
    metin: sigdir(bloklar, bas, "📄 Ayrıntılı özet için numaraya bas." + uyariNotu(veri.gundem || [])),
    klavye: [detay, [geriTusu]].filter((s) => s.length),
  };
}

const geriTusu = { text: "← Alanlar", callback_data: "m" };
const gundemTusu = { text: "← Gündem", callback_data: "h" };

// ------------------------------------------------------------ 📰 Gündem
function gundemMenuEkrani(gv) {
  if (!gv) {
    return {
      metin: "📰 <b>Gündem</b>\n\nGündem her perşembe sabah hazırlanıyor; ilk liste henüz çıkmadı.",
      klavye: [[geriTusu]],
    };
  }
  const bolumler = Object.entries(gv.bolumler || {});
  const satirlar = bolumler.map(([, b]) => `${esc(b.ad)}: ${b.ogeler.length} haber`);
  const uyari = gv.hatalar?.length
    ? `\n\n<i>⚠️ Bu hafta okunamayan kaynaklar: ${esc(gv.hatalar.join("; "))}</i>` : "";
  const tuslar = bolumler.map(([kod, b]) => ({ text: `${b.ad} (${b.ogeler.length})`, callback_data: `h:${kod}` }));
  const klavye = [];
  for (let i = 0; i < tuslar.length; i += 2) klavye.push(tuslar.slice(i, i + 2));
  klavye.push([geriTusu]);
  return {
    metin: `📰 <b>Gündem</b>\n${esc(gv.hafta)} · kılavuzlar, teknoloji, Türkiye ve yeni RCT'ler\n\n` +
      satirlar.join("\n") + uyari + modelNotu(gv),
    klavye,
  };
}

function haberBlogu(no, o) {
  const tarih = o.tarih ? ` · ${esc(o.tarih.split("-").reverse().join("."))}` : "";
  const rct = o.nct
    ? `\n${o.n ? `${o.n} hasta · ` : ""}${esc(o.ulke || "ülke belirtilmemiş")}` +
      (o.sponsor ? ` · ${esc(o.sponsor)}` : "")
    : "";
  return (
    `<b>${no}. ${esc(o.baslik_tr || o.baslik)}</b>\n` +
    esc(o.ozet || "") + (o.sayi_uyarisi ? " ⚠️" : "") + rct + "\n" +
    `<a href="${esc(o.url)}">${esc(o.nct || o.kaynak)}</a>` +
    (o.benzer ? ` · +${o.benzer} kaynak daha` : "") + tarih
  );
}

function haberBolumEkrani(gv, kod) {
  const b = gv?.bolumler?.[kod];
  if (!b) return { metin: "Bu bölüm bu hafta hazırlanamadı.", klavye: [[gundemTusu]] };
  const bas = `<b>${esc(b.ad)}</b>\n${esc(gv.hafta)} · ${b.aday} aday tarandı`;
  const son = "<i>Başlık ve özetler yapay zekâ ile Türkçeleştirildi; ayrıntı için kaynağa bak." +
    (b.ogeler.some((o) => o.sayi_uyarisi) ? " ⚠️: özetteki bazı sayılar kaynak metinde yok." : "") + "</i>";
  // HTML'i ortadan kesmemek için sığmayan haberler bütün olarak dışarıda kalır
  const bloklar = [];
  for (const [i, o] of b.ogeler.entries()) {
    const blok = haberBlogu(i + 1, o);
    if ([bas, ...bloklar, blok, son].join("\n\n").length > SINIR) break;
    bloklar.push(blok);
  }
  if (!bloklar.length) bloklar.push("<i>Bu hafta bu bölümde kayda değer bir gelişme yok.</i>");
  return { metin: [bas, ...bloklar, son].join("\n\n"), klavye: [[gundemTusu, geriTusu]] };
}

// ------------------------------------------------------- 🌍 Dünya brifingi
const dunyaTusu = { text: "← Brifing", callback_data: "w" };
const BAYRAK = { "ABD": "🇺🇸", "Çin": "🇨🇳", "Avrupa": "🇪🇺", "Küresel": "🌍", "Diğer": "🌐" };

function dunyaMenuEkrani(dv) {
  if (!dv) {
    return {
      metin: "🌍 <b>Dünya brifingi</b>\n\nBrifing her cumartesi sabah hazırlanıyor; ilki henüz çıkmadı.",
      klavye: [[geriTusu]],
    };
  }
  const bloklar = [];
  const b = dv.brifing;
  if (b?.giris) bloklar.push(`<i>${esc(b.giris)}</i>`);
  for (const [i, ab] of (b?.ana_basliklar || []).entries()) {
    const kaynaklar = ab.kaynaklar.map((k) => `<a href="${esc(k.url)}">${esc(k.ad)}</a>`).join(", ");
    bloklar.push(`<b>${i + 1}. ${esc(ab.baslik)}</b>\n${esc(ab.aciklama)}${ab.sayi_uyarisi ? " ⚠️" : ""}\n🔗 ${kaynaklar}`);
  }
  if (!b) bloklar.push("<i>Bu hafta brifing metni üretilemedi; haberler aşağıdaki bölümlerde.</i>");
  const bolumler = Object.entries(dv.bolumler || {});
  const son = "<i>Başlık ve özetler yapay zekâ ile Türkçeleştirildi; ayrıntı için kaynağa bak." +
    ((b?.ana_basliklar || []).some((ab) => ab.sayi_uyarisi) ? " ⚠️: bazı sayılar kaynak haberlerde yok." : "") +
    (dv.hatalar?.length ? `\n⚠️ Okunamayan kaynaklar: ${esc(dv.hatalar.join("; "))}` : "") + "</i>" + modelNotu(dv);
  const tuslar = bolumler.map(([kod, x]) => ({ text: `${x.ad} (${x.ogeler.length})`, callback_data: `w:${kod}` }));
  const klavye = [];
  for (let i = 0; i < tuslar.length; i += 2) klavye.push(tuslar.slice(i, i + 2));
  klavye.push([geriTusu]);
  return {
    metin: sigdir(bloklar, `🌍 <b>Dünya brifingi</b>\n${esc(dv.hafta)} · ${dv.aday ?? "?"} haber tarandı`, son),
    klavye,
  };
}

function dunyaBolumEkrani(dv, kod) {
  const b = dv?.bolumler?.[kod];
  if (!b) return { metin: "Bu bölüm bu hafta hazırlanamadı.", klavye: [[dunyaTusu, geriTusu]] };
  const bas = `<b>${esc(b.ad)}</b>\n${esc(dv.hafta)}`;
  const son = "<i>Başlık ve özetler yapay zekâ ile Türkçeleştirildi; ayrıntı için kaynağa bak." +
    (b.ogeler.some((o) => o.sayi_uyarisi) ? " ⚠️: özetteki bazı sayılar kaynak metinde yok." : "") + "</i>";
  const bloklar = [];
  for (const [i, o] of b.ogeler.entries()) {
    const blok = haberBlogu(i + 1, { ...o, baslik_tr: `${BAYRAK[o.bolge] || "🌐"} ${o.baslik_tr || o.baslik}` });
    if ([bas, ...bloklar, blok, son].join("\n\n").length > SINIR) break;
    bloklar.push(blok);
  }
  if (!bloklar.length) bloklar.push("<i>Bu hafta bu bölümde kayda değer bir gelişme yok.</i>");
  return { metin: [bas, ...bloklar, son].join("\n\n"), klavye: [[dunyaTusu, geriTusu]] };
}

// ---------------------------------------------------------- ayrıntılı özet
// Talimat ve şema motor/detay.py ile aynı tutulmalı (pazartesi toplu hazırlık)
const DETAY_TALIMATI = `Sen genel cerrahi alanında deneyimli bir akademisyensin ve
yeni mezun bir hekime journal club tarzında makale anlatıyorsun.
Aşağıdaki makaleyi Türkçe olarak yapılandırılmış biçimde özetle.

Kurallar:
- Tıbbi terimleri ve kısaltmaları İngilizce bırak (anastomotic leak, hazard
  ratio, RCT, per-protocol, NNT vb.). Cümle yapısı Türkçe olsun.
- YALNIZCA verilen metindeki bilgiyi kullan. Metinde olmayan sayı veya
  sonuç uydurma. Bir bilgi metinde yoksa "belirtilmemiş" de.
- Ana bulgularda sayıları (oran, %95 CI, p) mutlaka ver. Sayıları her zaman
  RAKAMLA yaz (750 hasta, %59); asla yazıyla yazma.
- "pratige_etkisi" kısmında, bulguların klinik pratiği değiştirip
  değiştirmeyeceğini kanıt düzeyiyle birlikte dengeli biçimde değerlendir.
- "journal_club_sorulari": çalışmayı eleştirel okumaya yönelten 2-3 soru.
- "pico": dört alanın HER BİRİNİ kısa bir ifadeyle doldur (en fazla 1 cümle).
  Gözlemsel çalışmalarda I = incelenen yaklaşım/maruziyet, C = karşılaştırma
  grubu; meta-analizde dahil edilen çalışmaların PICO'sunu yaz. Alanlara
  asla talimat, açıklama veya "belirtilmemiş" dışında meta yorum yazma.`;

const DETAY_SEMASI = {
  type: "OBJECT",
  properties: {
    baslik_tr: { type: "STRING" },
    tek_cumle: { type: "STRING" },
    tasarim: { type: "STRING" },
    pico: {
      type: "OBJECT",
      properties: {
        P: { type: "STRING" }, I: { type: "STRING" },
        C: { type: "STRING" }, O: { type: "STRING" },
      },
    },
    ana_bulgular: { type: "ARRAY", items: { type: "STRING" } },
    guclu_yanlar: { type: "ARRAY", items: { type: "STRING" } },
    sinirliliklar: { type: "ARRAY", items: { type: "STRING" } },
    pratige_etkisi: { type: "STRING" },
    journal_club_sorulari: { type: "ARRAY", items: { type: "STRING" } },
  },
  required: ["baslik_tr", "tek_cumle", "tasarim", "ana_bulgular",
    "sinirliliklar", "pratige_etkisi"],
};

// ------------------------------------------------------ yapay zekâ zinciri
// Sırayla denenir: biri yoğunsa (503), kotası dolduysa ya da bozuk yanıt
// verirse sıradakine geçilir. Groq (GROQ_API_KEY varsa) ve Cloudflare'in kendi
// Workers AI'ı (AI bağlantısı varsa) Google dışı ücretsiz yedeklerdir.
// Ücretsiz kota model başına ayrı: biri günlük kotasını doldurunca diğeri
// devreye girer. Gemini 2.5 modelleri Eylül 2026'da yeni projelere kapandı.
const GEMINI_YEDEK = ["gemini-3.7-flash", "gemini-3.5-flash", "gemini-flash-lite-latest", "gemini-3.5-flash-lite"];
const WORKERS_AI_MODEL = "@cf/meta/llama-3.3-70b-instruct-fp8-fast";
const YOGUN_BEKLEME = 3000;
// Süre sınırları (ms). Telegram'a en geç TELEGRAM_BEKLEME içinde yanıt dönülür; iş arka planda
// (waitUntil, Cloudflare'de yanıttan sonra en çok ~30 sn) sürer. Toplam yapay zekâ süresi buna sığar.
const GEMINI_SURE = 22000;
const GROQ_SURE = 15000;
const WORKERS_AI_SURE = 25000;
const YZ_TOPLAM_SURE = 40000;
// Bütün iş isteğin başından en çok IS_TOPLAM_SURE sürer (Telegram'a dönüşe kadar ≤25 sn + waitUntil ~30 sn).
// Bitiş zamanı env.IS_BITIS olarak taşınır; yapay zekâ zinciri ondan KAYIT_PAYI önce durur (KV + mesaj için).
const IS_TOPLAM_SURE = 44000;
const WAITUNTIL_PAYI = 30000;
const KAYIT_PAYI = 3000;
const KAYNAK_SURE = 5000; // PubMed / EuropePMC / NCBI tam metin

function telegramBekleme(env) {
  const v = env.TELEGRAM_BEKLEME_SN;
  const n = Number(v);
  if (v == null || v === "" || !Number.isFinite(n)) return 20000;
  return Math.min(25, Math.max(0, n)) * 1000;
}

// tekrar: aynı model bir kez daha denenebilir (429 dakika kotası)
// yogun: sağlayıcı genel olarak yoğun/yanıtsız (500/503, zaman aşımı) → aynı firmanın diğer modellerini bekleme
class YzHatasi extends Error {
  constructor(mesaj, tekrar = false, yogun = false) { super(mesaj); this.tekrar = tekrar; this.yogun = yogun; }
}

const zamanAsimiMi = (e) => e?.name === "TimeoutError" || e?.name === "AbortError";

// fetch'i süre sınırıyla çağırır; zaman aşımını YzHatasi'na çevirir (sıradakine geçilir, aynı model tekrar denenmez)
async function sureliFetch(ad, url, opt, sure) {
  try {
    const r = await fetch(url, { ...opt, signal: AbortSignal.timeout(sure) });
    return { r, metin: await r.text() };
  } catch (e) {
    if (zamanAsimiMi(e)) throw new YzHatasi(`${ad}: ${Math.round(sure / 1000)} sn içinde yanıt yok`, false, true);
    throw new YzHatasi(`${ad}: ${e.message}`, false, true);
  }
}

// Gemini şeması (type: "OBJECT") → standart JSON Schema (type: "object")
const jsonSemasi = (s) => Array.isArray(s) ? s.map(jsonSemasi)
  : s && typeof s === "object"
    ? Object.fromEntries(Object.entries(s).map(([k, v]) =>
      [k, k === "type" && typeof v === "string" ? v.toLowerCase() : jsonSemasi(v)]))
    : s;

function jsonCoz(metin) {
  const t = String(metin).trim().replace(/^```(?:json)?\s*|\s*```$/g, "");
  try { return JSON.parse(t); } catch (e) {
    const m = t.match(/[[{][\s\S]*[\]}]/);
    if (!m) throw e;
    return JSON.parse(m[0]);
  }
}

const semaUyuyor = (v, sema) => v && typeof v === "object" && !Array.isArray(v) &&
  (sema.required || []).every((k) => k in v);

const geminiSaglayici = (env, model) => ({
  ad: model, azami: Infinity, google: true,
  async cagir(metin, sema, kalan = GEMINI_SURE) {
    const { r, metin: govde } = await sureliFetch(model,
      `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-goog-api-key": env.GEMINI_API_KEY },
        body: JSON.stringify({
          contents: [{ role: "user", parts: [{ text: metin }] }],
          generationConfig: { temperature: 0.2, responseMimeType: "application/json", responseSchema: sema },
        }),
      }, Math.min(GEMINI_SURE, kalan));
    if (!r.ok) throw new YzHatasi(`${model} ${r.status}: ${govde.slice(0, 200)}`,
      r.status === 429, [500, 502, 503, 504].includes(r.status));
    const j = JSON.parse(govde);
    return jsonCoz(j.candidates?.[0]?.content?.parts?.map((p) => p.text || "").join("") || "");
  },
});

const groqSaglayici = (env) => {
  const model = env.GROQ_MODEL || "openai/gpt-oss-120b";
  return {
    ad: `groq/${model}`, azami: 20000, // ücretsiz plan: dakikada 8 bin token
    async cagir(metin, sema, kalan = GROQ_SURE) {
      const { r, metin: govde } = await sureliFetch("groq", "https://api.groq.com/openai/v1/chat/completions", {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${env.GROQ_API_KEY}` },
        body: JSON.stringify({
          model, temperature: 0.2, response_format: { type: "json_object" },
          messages: [{ role: "user", content: metin +
            "\n\nYanıtı YALNIZCA şu JSON şemasına uyan tek bir JSON nesnesi olarak ver:\n" +
            JSON.stringify(jsonSemasi(sema)) }],
        }),
      }, Math.min(GROQ_SURE, kalan));
      if (!r.ok) throw new YzHatasi(`groq ${r.status}: ${govde.slice(0, 200)}`);
      return jsonCoz(JSON.parse(govde).choices?.[0]?.message?.content || "");
    },
  };
};

const workersAiSaglayici = (env) => ({
  ad: `workers-ai/${WORKERS_AI_MODEL.split("/").pop()}`, azami: 80000, // ~24k token bağlam
  async cagir(metin, sema, kalan = WORKERS_AI_SURE) {
    // env.AI.run süre sınırı almıyor: zaman aşımı sinyaliyle yarıştırılır
    const sure = Math.min(WORKERS_AI_SURE, kalan);
    const sinyal = AbortSignal.timeout(sure);
    const zaman = new Promise((_, red) => sinyal.addEventListener("abort", () =>
      red(new YzHatasi(`workers-ai: ${Math.round(sure / 1000)} sn içinde yanıt yok`, false, true)), { once: true }));
    const r = await Promise.race([env.AI.run(WORKERS_AI_MODEL, {
      messages: [{ role: "user", content: metin }],
      response_format: { type: "json_schema", json_schema: jsonSemasi(sema) },
      max_tokens: 2500, temperature: 0.2,
    }), zaman]);
    return typeof r.response === "string" ? jsonCoz(r.response) : r.response;
  },
});

function saglayicilar(env) {
  const ana = env.GEMINI_MODEL || "gemini-flash-latest";
  const gemini = [ana, ...GEMINI_YEDEK.filter((m) => m !== ana)].map((m) => geminiSaglayici(env, m));
  const disari = [];
  if (env.GROQ_API_KEY) disari.push(groqSaglayici(env));
  if (env.AI) disari.push(workersAiSaglayici(env));
  // Güçlü Gemini modelleri → Google dışı yedekler → Lite modeller. Google
  // genel olarak yoğunken kullanıcı tüm Gemini listesini beklemesin diye
  // dış yedekler Lite'lardan önce
  const lite = gemini.filter((s) => s.ad.includes("lite"));
  return [...gemini.filter((s) => !lite.includes(s)), ...disari, ...lite];
}

// {veri, model} döndürür
// Bir Gemini modeli yoğun (500/503) ya da yanıtsızsa (zaman aşımı) Google genel olarak yoğun
// sayılır: kalan Gemini modelleri sıranın sonuna atılır, önce Google dışı yedekler (Groq, Workers AI)
// denenir. Toplam süre YZ_TOPLAM_SURE'yi geçmez; süre dolunca kalanlar denenmez.
async function yz(env, metin, sema) {
  const bitis = Math.min(Date.now() + YZ_TOPLAM_SURE, (env.IS_BITIS ?? Infinity) - KAYIT_PAYI);
  let sonHata = "";
  let googleYogun = false;
  let kuyruk = saglayicilar(env).filter((s) => metin.length <= s.azami); // ücretsiz sınırı aşan metin gönderilmez
  while (kuyruk.length) {
    const s = kuyruk.shift();
    for (let deneme = 0; deneme < 2; deneme++) {
      const kalan = bitis - Date.now();
      if (kalan < 2000) { sonHata ||= "süre doldu"; kuyruk = []; break; }
      try {
        const veri = await s.cagir(metin, sema, kalan);
        if (!semaUyuyor(veri, sema)) throw new YzHatasi(`${s.ad}: yanıt şemaya uymuyor`);
        return { veri, model: s.ad };
      } catch (e) {
        sonHata = e.message.slice(0, 120);
        console.log("Yapay zekâ hatası", s.ad, e.message.slice(0, 300));
        if (e.yogun && s.google && !googleYogun) {
          googleYogun = true;
          kuyruk = [...kuyruk.filter((x) => !x.google), ...kuyruk.filter((x) => x.google)];
        }
        if (!e.tekrar || deneme === 1 || bitis - Date.now() < YOGUN_BEKLEME + 5000) break; // sıradaki sağlayıcı
        await new Promise((ok) => setTimeout(ok, YOGUN_BEKLEME));
      }
    }
  }
  throw new Error(`Yapay zekâ şu an yanıt vermiyor (${sonHata}). Birkaç dakika sonra tekrar dene.`);
}

// ------------------------------------------------- uydurma sayı denetimi
// motor/denetim.py ile aynı mantık: özetteki her sayı kaynak metinde geçiyor
// mu? Ondalık virgül/nokta, binlik ayırıcı, sondaki sıfırlar ve İngilizce
// yazıyla sayılar ("Thirty-six") farkı yok sayılır; tek basamaklılar denetlenmez.
const BIRLER = ["zero", "one", "two", "three", "four", "five", "six", "seven", "eight",
  "nine", "ten", "eleven", "twelve", "thirteen", "fourteen", "fifteen", "sixteen",
  "seventeen", "eighteen", "nineteen"];
const ONLAR = ["twenty", "thirty", "forty", "fifty", "sixty", "seventy", "eighty", "ninety"];
const SOZCUK_SAYI = new RegExp(`\\b(?:(${ONLAR.join("|")})(?:[- ](${BIRLER.slice(1, 10).join("|")}))?|(${BIRLER.join("|")}))\\b`, "gi");
const SAYI = /\d+(?:[.,]\d+)*/g;
const tamSayi = (x) => x.replace(/^0+(?=\d)/, "");
const ondalikNokta = (t) => String(t || "").replace(/(?<![\d.,])[.,](\d)/g, "0.$1"); // ".047" → "0.047"

function bicimler(s) {
  const b = new Set();
  const nokta = s.replace(/,/g, ".");
  const parca = nokta.split(".");
  if (parca.length === 2) {
    const kesir = parca[1].replace(/0+$/, "");
    b.add(kesir ? `${tamSayi(parca[0])}.${kesir}` : tamSayi(parca[0]));
  }
  if (/^\d{1,3}([.,]\d{3})+$/.test(s)) b.add(tamSayi(s.replace(/[.,]/g, "")));
  if (!b.size) b.add(/^\d+$/.test(nokta) ? tamSayi(nokta) : nokta);
  return b;
}

function kaynakSayilari(metin) {
  metin = ondalikNokta(metin);
  const k = new Set();
  for (const [, onlar, birler, tek] of metin.matchAll(SOZCUK_SAYI)) {
    k.add(String(tek ? BIRLER.indexOf(tek.toLowerCase())
      : 20 + 10 * ONLAR.indexOf(onlar.toLowerCase()) + (birler ? BIRLER.indexOf(birler.toLowerCase()) : 0)));
  }
  for (const s of metin.match(SAYI) || []) for (const x of bicimler(s)) k.add(x);
  for (const [, bas, son] of metin.matchAll(/(?<![\d.,])(\d{1,3})[   ](\d{3})(?![\d.,]\d)/g)) {
    k.add(tamSayi(bas + son)); // "€53 562"
  }
  return k;
}

// Özetteki, kaynakta bulunamayan sayılar
// "%95 CI", "95% CI", "%95 güven aralığı" veri değil kalıp ifade
const GUVEN_ARALIGI = /%\s?95\s?(?=CI|GA|güven)|95\s?%\s?(?=CI|GA|güven)/gi;

function sayiDenetimi(ozet, kaynak) {
  const kaynaktaki = kaynakSayilari(kaynak);
  const sonuc = [];
  for (const s of ondalikNokta(String(ozet || "").replace(GUVEN_ARALIGI, "")).match(SAYI) || []) {
    if (/^\d$/.test(s) || sonuc.includes(s)) continue;
    if (![...bicimler(s)].some((x) => kaynaktaki.has(x))) sonuc.push(s);
  }
  return sonuc;
}

const tumMetin = (v) => typeof v === "string" ? v
  : Array.isArray(v) ? v.map(tumMetin).join("\n")
    : v && typeof v === "object" ? Object.values(v).map(tumMetin).join("\n") : "";

const sayiUyarisi = (sayilar) => sayilar?.length
  ? `⚠️ Şu sayılar kaynak metinde bulunamadı: ${sayilar.join(", ")} — makaleden teyit et.` : "";

function jatsMetne(xml) {
  // JATS tam metninden kaynakça ve tabloları atıp düz metin çıkarır
  const govde = (xml.match(/<body[\s\S]*<\/body>/) || [""])[0];
  return govde
    .replace(/<ref-list[\s\S]*?<\/ref-list>/g, "")
    .replace(/<table-wrap[\s\S]*?<\/table-wrap>/g, "")
    .replace(/<xref[^>]*>[\s\S]*?<\/xref>/g, "")
    .replace(/<title>/g, "\n\n## ").replace(/<\/title>/g, "\n")
    .replace(/<\/p>/g, "\n")
    .replace(/<[^>]+>/g, "")
    .replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&")
    .replace(/\s*\[[,\s–-]*\]/g, "") // atıf numaralarından kalan boş köşeli parantezler
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

async function tamMetin(pmc) {
  if (!pmc) return "";
  const kaynaklar = [
    `https://www.ebi.ac.uk/europepmc/webservices/rest/${pmc}/fullTextXML`,
    `https://eutils.ncbi.nlm.nih.gov/entrez/eutils/efetch.fcgi?db=pmc&id=${pmc.replace("PMC", "")}&tool=cerrahi-literatur-botu`,
  ];
  for (const url of kaynaklar) {
    try {
      const r = await fetch(url, { signal: AbortSignal.timeout(KAYNAK_SURE) });
      if (!r.ok) continue;
      const metin = jatsMetne(await r.text());
      if (metin.length > 2000) return metin.slice(0, 60000);
    } catch (e) {
      console.log("tam metin hatası", url, e.message);
    }
  }
  return "";
}

async function pubmeddenGetir(pmid) {
  // hafta.json'da olmayan (eski haftadan kalma) makaleler için
  const r = await fetch(
    `https://eutils.ncbi.nlm.nih.gov/entrez/eutils/efetch.fcgi?db=pubmed&id=${pmid}&retmode=xml&tool=cerrahi-literatur-botu`,
    { signal: AbortSignal.timeout(KAYNAK_SURE) });
  const x = await r.text();
  const al = (re) => (x.match(re) || [, ""])[1].replace(/<[^>]+>/g, "").trim();
  const ozet = [...x.matchAll(/<AbstractText([^>]*)>([\s\S]*?)<\/AbstractText>/g)]
    .map(([, attr, t]) => {
      const e = (attr.match(/Label="([^"]+)"/) || [, ""])[1];
      return (e ? e + ": " : "") + t.replace(/<[^>]+>/g, "");
    }).join("\n");
  return {
    pmid, baslik: al(/<ArticleTitle>([\s\S]*?)<\/ArticleTitle>/), ozet,
    dergi: al(/<MedlineTA>([\s\S]*?)<\/MedlineTA>/), yil: al(/<PubDate>\s*<Year>(\d{4})/),
    pmc: al(/<ArticleId IdType="pmc">([^<]+)</), doi: al(/<ArticleId IdType="doi">([^<]+)</),
    tip_etiketi: "",
  };
}

function detayMetni({ m, d, tam: tamMetinVar, sayi_uyarisi: hatali, model }) {
  const liste = (x) => (x || []).map((s) => `• ${esc(s)}`).join("\n");
  const kaynak = (tamMetinVar
    ? "🔓 Tam metin üzerinden hazırlandı"
    : "⚠️ Yalnızca özet (abstract) üzerinden hazırlandı") +
    (hatali?.length ? `\n<b>${esc(sayiUyarisi(hatali))}</b>` : "");
  const p = d.pico || {};
  const bolumler = [
    `📄 <b>${esc(d.baslik_tr || m.baslik)}</b>\n<i>${esc(m.baslik)}</i>\n` +
      `${esc(m.dergi)}${m.yil ? " · " + esc(m.yil) : ""}` +
      `${m.tip_etiketi ? " · " + esc(m.tip_etiketi) : ""}\n${kaynak}`,
    `<b>Bir cümlede</b>\n${esc(d.tek_cumle)}`,
    `<b>Tasarım</b>\n${esc(d.tasarim)}`,
    p.P || p.I ? `<b>PICO</b>\n• P: ${esc(p.P)}\n• I: ${esc(p.I)}\n• C: ${esc(p.C)}\n• O: ${esc(p.O)}` : "",
    `<b>Ana bulgular</b>\n${liste(d.ana_bulgular)}`,
    d.guclu_yanlar?.length ? `<b>Güçlü yanlar</b>\n${liste(d.guclu_yanlar)}` : "",
    `<b>Sınırlılıklar</b>\n${liste(d.sinirliliklar)}`,
    `<b>Pratiğe etkisi</b>\n${esc(d.pratige_etkisi)}`,
    d.journal_club_sorulari?.length
      ? `<b>Journal club soruları</b>\n${d.journal_club_sorulari.map((s, i) => `${i + 1}. ${esc(s)}`).join("\n")}`
      : "",
    `🔗 <a href="${esc(kaynakBag(m).url)}">${esc(kaynakBag(m).ad)}</a>` +
      (m.doi ? ` · <a href="https://doi.org/${esc(m.doi)}">Makale</a>` : "") +
      (m.tez_no ? `\n${esc(m.yazar)}${m.danisman ? " · Danışman: " + esc(m.danisman) : ""}` : "") +
      `\n<i>Yapay zekâ özetidir${model ? ` (${esc(model)})` : ""}; klinik karar için makalenin kendisine başvur.</i>`,
  ];
  return bolumler.filter(Boolean).join("\n\n");
}

const GUN = 60 * 60 * 24;

async function kvJson(env, anahtar) {
  if (!env.ONBELLEK) return null;
  const v = await env.ONBELLEK.get(anahtar);
  return v ? JSON.parse(v) : null;
}

async function kvYaz(env, anahtar, deger, gun = 120) {
  if (!env.ONBELLEK) return;
  await env.ONBELLEK.put(anahtar, typeof deger === "string" ? deger : JSON.stringify(deger),
    { expirationTtl: GUN * gun });
}

async function makaleGetir(env, pmid) {
  let m = null;
  try {
    m = makaleBul(await haftaVerisi(env), pmid);
  } catch (e) { /* aşağıda PubMed'den denenir */ }
  if (pmid.startsWith("tez")) {
    // YÖK tezleri PubMed'de yok; liste değiştiyse KV'deki kayıt kullanılır
    if (!m) throw new Error("Bu tez artık haftanın listesinde değil");
    return m;
  }
  if (!m || !m.ozet) m = { ...(await pubmeddenGetir(pmid)), alan: m?.alan || "" };
  return m;
}

// Ayrıntılı özet: {m, d, tam, model} — KV'de 120 gün saklanır.
// yzIzni false ise (soru-cevap) özet yoksa yapay zekâ çağrılmaz: tek istekte iki yapay zekâ çağrısı süreye sığmaz.
async function detayHazirla(env, pmid, sohbet, yzIzni = true) {
  const kayitli = await kvJson(env, `detay:${pmid}`);
  if (kayitli) return kayitli;
  // Pazartesi hazırlandıysa yapay zekâ çağrılmaz; KV'ye de yazılır ki liste
  // değiştikten sonra da (arşiv, soru-cevap) kalsın
  const hazir = (await detayVerisi(env))?.detaylar?.[pmid];
  if (hazir) {
    const kayit = { m: await makaleGetir(env, pmid), ...hazir };
    await kvYaz(env, `detay:${pmid}`, kayit);
    return kayit;
  }
  if (!yzIzni) throw new Error("bu makalenin ayrıntılı özeti henüz hazır değil. Önce 📄 tuşuyla ayrıntılı özeti aç, sonra soruyu yeniden yaz.");
  if (env.ONBELLEK) {
    if (await env.ONBELLEK.get(`kilit:${pmid}`)) {
      // Aynı makale zaten hazırlanıyor: sessiz kalma, ne olduğunu söyle
      if (sohbet) {
        await tg(env, "sendMessage", {
          chat_id: sohbet,
          text: "⏳ Bu makalenin ayrıntılı özeti şu an hazırlanıyor. Birkaç saniye sonra tekrar dene.",
        });
      }
      return null;
    }
    await env.ONBELLEK.put(`kilit:${pmid}`, "1", { expirationTtl: 120 });
  }
  // Kilit her durumda kalkar: yapay zekâ ya da kaynak hata verirse makale 2 dk kilitli kalmasın
  // (önceden yalnızca 📄 yolu siliyordu; 📌 Arşive ekle ve 📸 İçerik adayı yolunda kalıyordu)
  try {
    if (sohbet) await tg(env, "sendChatAction", { chat_id: sohbet, action: "typing" });
    const m = await makaleGetir(env, pmid);
    const tam = await tamMetin(m.pmc);
    if (tam) await kvYaz(env, `metin:${pmid}`, tam, 30); // soru-cevap için
    const girdi =
      `${DETAY_TALIMATI}\n\n---\nDergi: ${m.dergi} (${m.yil || ""})\n` +
      `Çalışma tipi (PubMed): ${m.tip_etiketi || "belirtilmemiş"}\n` +
      `Başlık: ${m.baslik}\n\nÖzet (abstract):\n${m.ozet || "(yok)"}` +
      (tam ? `\n\nTAM METİN:\n${tam}` : "");
    const { veri: d, model } = await yz(env, girdi, DETAY_SEMASI);
    const kayit = { m, d, tam: Boolean(tam), model };
    const hatali = sayiDenetimi(tumMetin(d),
      `${m.dergi} ${m.yil || ""} ${m.tip_etiketi || ""} ${m.baslik} ${m.ozet || ""} ${tam}`);
    if (hatali.length) kayit.sayi_uyarisi = hatali;
    await kvYaz(env, `detay:${pmid}`, kayit);
    return kayit;
  } finally {
    if (env.ONBELLEK) await env.ONBELLEK.delete(`kilit:${pmid}`).catch(() => {});
  }
}

function detayKlavye(pmid, oy) {
  return [
    [
      { text: oy === 1 ? "✅ 👍 Faydalı" : "👍 Faydalı", callback_data: `o:1:${pmid}` },
      { text: oy === 0 ? "✅ 👎 Değil" : "👎 Değil", callback_data: `o:0:${pmid}` },
    ],
    [
      { text: "📌 Arşive ekle", callback_data: `n:${pmid}` },
      { text: "📸 İçerik adayı", callback_data: `i:${pmid}` },
    ],
    [{ text: "❓ Soru sor", callback_data: `s:${pmid}` }, geriTusu],
  ];
}

async function detayGonder(env, sohbet, pmid) {
  const k = await detayHazirla(env, pmid, sohbet);
  if (!k) return;
  const oy = (await kvJson(env, `oy:${pmid}`))?.oy;
  const parcalar = parcala(detayMetni(k));
  for (let i = 0; i < parcalar.length; i++) {
    const son = i === parcalar.length - 1;
    await tg(env, "sendMessage", {
      chat_id: sohbet, text: parcalar[i], parse_mode: "HTML",
      link_preview_options: { is_disabled: true },
      ...(son ? { reply_markup: { inline_keyboard: detayKlavye(pmid, oy) } } : {}),
    });
  }
}

// ------------------------------------------------------------- 👍 / 👎
async function oyVer(env, q, pmid, oy) {
  const k = await kvJson(env, `detay:${pmid}`);
  const m = k?.m || (await makaleGetir(env, pmid));
  const kayit = { oy, dergi: m.dergi, tip: m.tip || "", alan: m.alan || "", tarih: new Date().toISOString() };
  // Oy anahtarın metadata'sına da yazılır: listeleme her oy için ayrı KV okuması yapmasın.
  // (KV metadata sınırı 1024 bayt; aşan kayıt metadata'sız yazılır, listede ayrıca okunur.)
  if (env.ONBELLEK) {
    const metin = JSON.stringify(kayit);
    await env.ONBELLEK.put(`oy:${pmid}`, metin, {
      expirationTtl: GUN * 730, ...(new TextEncoder().encode(metin).length <= 1000 ? { metadata: kayit } : {}),
    });
  }
  await tg(env, "answerCallbackQuery", {
    callback_query_id: q.id, text: oy ? "👍 Kaydedildi, benzerlerini öne çıkaracağım" : "👎 Kaydedildi",
  });
  // Tuşlarda seçimi göster
  await tg(env, "editMessageReplyMarkup", {
    chat_id: q.message.chat.id, message_id: q.message.message_id,
    reply_markup: { inline_keyboard: detayKlavye(pmid, oy) },
  });
  // Arşivdeyse Notion'daki "Oyum" alanını da güncelle
  const sayfa = await kvJson(env, `notion:${pmid}`);
  if (sayfa && env.NOTION_TOKEN) {
    await notion(env, `pages/${sayfa.id}`, "PATCH", {
      properties: { "Oyum": { select: { name: oy ? "👍 Faydalı" : "👎 Değil" } } },
    }).catch((e) => console.log("Notion oy hatası", e.message));
  }
}

async function oylariListele(env) {
  const oylar = [];
  if (!env.ONBELLEK) return oylar;
  let cursor;
  do {
    const l = await env.ONBELLEK.list({ prefix: "oy:", cursor });
    for (const k of l.keys) {
      let v = k.metadata;
      if (!v) {
        // Metadata'sız eski oy: bir kez okunur ve metadata'yla (aynı son kullanma tarihiyle) yeniden yazılır
        v = await kvJson(env, k.name);
        const metin = v && JSON.stringify(v);
        if (metin && new TextEncoder().encode(metin).length <= 1000) {
          await env.ONBELLEK.put(k.name, metin, {
            metadata: v, ...(k.expiration ? { expiration: k.expiration } : { expirationTtl: GUN * 730 }),
          });
        }
      }
      if (v) oylar.push({ pmid: k.name.slice(3), ...v });
    }
    cursor = l.list_complete ? null : l.cursor;
  } while (cursor);
  return oylar;
}

// ------------------------------------------------------------- 👀 dolaylı ilgi
// Gösterilen makaleler (g: alan ekranı ya da öne çıkanlar açıldı) ve açılanlar (d: ayrıntılı özet,
// p: listedeki PubMed bağlantısı) makale başına tek anahtarda, açık/kapalı işaret olarak tutulur;
// yalnızca yeni bir işaret gelince yazılır (tekrar açmak sayıyı şişirmez, KV yazma kotası korunur).
// Pazartesi hazırlığı /ilgi ucundan okur: dergi ve çalışma tipi başına açılma oranı kişisel puana eklenir.
async function ilgiKaydet(env, m, isaret) {
  if (!env.ONBELLEK || !/^\d{1,9}$/.test(String(m?.pmid || ""))) return;
  const anahtar = `ilgi:${m.pmid}`;
  const eski = (await kvJson(env, anahtar)) || {};
  if (eski[isaret] && eski.dergi) return;
  const kayit = {
    ...eski, dergi: eski.dergi || m.dergi || "", tip: eski.tip || m.tip || "",
    alan: eski.alan || m.alan || "", [isaret]: 1, tarih: new Date().toISOString().slice(0, 10),
  };
  const metin = JSON.stringify(kayit);
  await env.ONBELLEK.put(anahtar, metin, {
    expirationTtl: GUN * 730, ...(new TextEncoder().encode(metin).length <= 1000 ? { metadata: kayit } : {}),
  });
}

async function gosterildi(env, makaleler, alanAdi) {
  await Promise.all((makaleler || []).map((m) =>
    ilgiKaydet(env, { ...m, alan: m.alan || alanAdi }, "g").catch((e) => console.log("ilgi hatası", e.message))));
}

async function ilgileriListele(env) {
  const ilgiler = [];
  if (!env.ONBELLEK) return ilgiler;
  let cursor;
  do {
    const l = await env.ONBELLEK.list({ prefix: "ilgi:", cursor });
    for (const k of l.keys) {
      const v = k.metadata || (await kvJson(env, k.name));
      if (v) ilgiler.push({ pmid: k.name.slice(5), ...v });
    }
    cursor = l.list_complete ? null : l.cursor;
  } while (cursor);
  return ilgiler;
}

async function istatistikGonder(env, sohbet) {
  const oylar = await oylariListele(env);
  const ilgiler = await ilgileriListele(env);
  const gorulen = ilgiler.filter((i) => i.g || i.d || i.p).length;
  const acilan = ilgiler.filter((i) => i.d || i.p).length;
  const ilgiSatiri = gorulen
    ? `\n👀 Listelerde ${gorulen} makale gördün, ${acilan} tanesini açtın (ayrıntılı özet ya da PubMed).`
    : "";
  if (!oylar.length) {
    if (gorulen) {
      return tg(env, "sendMessage", { chat_id: sohbet, parse_mode: "HTML",
        text: `📊 <b>Geri bildirimlerin</b>${ilgiSatiri}\n\nHenüz oy yok. Ayrıntılı özetlerin altındaki 👍 / 👎 tuşlarını kullan.` });
    }
    return tg(env, "sendMessage", { chat_id: sohbet, text: "Henüz oy yok. Ayrıntılı özetlerin altındaki 👍 / 👎 tuşlarını kullan." });
  }
  const say = (alan) => {
    const t = {};
    for (const o of oylar) {
      if (!o[alan]) continue;
      t[o[alan]] = t[o[alan]] || [0, 0];
      t[o[alan]][o.oy ? 0 : 1]++;
    }
    return Object.entries(t).sort((a, b) => (b[1][0] - b[1][1]) - (a[1][0] - a[1][1]))
      .slice(0, 6).map(([ad, [a, b]]) => `• ${esc(ad)}: 👍${a} 👎${b}`).join("\n");
  };
  const begeni = oylar.filter((o) => o.oy).length;
  const metin = `📊 <b>Geri bildirimlerin</b>\nToplam ${oylar.length} oy (👍${begeni} 👎${oylar.length - begeni})${ilgiSatiri}\n\n` +
    `<b>Dergiler</b>\n${say("dergi")}\n\n<b>Alanlar</b>\n${say("alan")}\n\n` +
    `<i>Oylar ve hangi makaleleri açtığın her pazartesi puanlamaya küçük bir kişisel katkı olarak ekleniyor.</i>`;
  return tg(env, "sendMessage", { chat_id: sohbet, text: metin, parse_mode: "HTML" });
}

// ------------------------------------------------------------- Notion
async function notion(env, yol, metod, govde) {
  const r = await fetch(`https://api.notion.com/v1/${yol}`, {
    method: metod,
    headers: {
      Authorization: `Bearer ${env.NOTION_TOKEN}`,
      "Notion-Version": "2022-06-28",
      "content-type": "application/json",
    },
    body: govde ? JSON.stringify(govde) : undefined,
  });
  const j = await r.json();
  if (!r.ok) throw new Error(`Notion ${r.status}: ${j.message || ""}`);
  return j;
}

const yazi = (t) => [{ type: "text", text: { content: String(t || "").slice(0, 1900) } }];
const blok = {
  baslik: (t) => ({ object: "block", type: "heading_3", heading_3: { rich_text: yazi(t) } }),
  paragraf: (t) => ({ object: "block", type: "paragraph", paragraph: { rich_text: yazi(t) } }),
  madde: (t) => ({ object: "block", type: "bulleted_list_item", bulleted_list_item: { rich_text: yazi(t) } }),
  numara: (t) => ({ object: "block", type: "numbered_list_item", numbered_list_item: { rich_text: yazi(t) } }),
  not: (t) => ({ object: "block", type: "callout", callout: { rich_text: yazi(t), icon: { emoji: "ℹ️" } } }),
};

function detayBloklari(k) {
  const { m, d } = k;
  const p = d.pico || {};
  const b = [
    blok.not(`${m.dergi}${m.yil ? " · " + m.yil : ""}${m.tip_etiketi ? " · " + m.tip_etiketi : ""} — ` +
      (k.tam ? "Tam metin üzerinden hazırlandı." : "Yalnızca özet (abstract) üzerinden hazırlandı.") +
      " Yapay zekâ özetidir; klinik karar için makalenin kendisine başvur." +
      (k.sayi_uyarisi?.length ? " " + sayiUyarisi(k.sayi_uyarisi) : "")),
    blok.baslik("Bir cümlede"), blok.paragraf(d.tek_cumle),
    blok.baslik("Tasarım"), blok.paragraf(d.tasarim),
  ];
  if (p.P || p.I) {
    b.push(blok.baslik("PICO"), ...["P", "I", "C", "O"].map((x) => blok.madde(`${x}: ${p[x] || "-"}`)));
  }
  b.push(blok.baslik("Ana bulgular"), ...(d.ana_bulgular || []).map(blok.madde));
  if (d.guclu_yanlar?.length) b.push(blok.baslik("Güçlü yanlar"), ...d.guclu_yanlar.map(blok.madde));
  b.push(blok.baslik("Sınırlılıklar"), ...(d.sinirliliklar || []).map(blok.madde));
  b.push(blok.baslik("Pratiğe etkisi"), blok.paragraf(d.pratige_etkisi));
  if (d.journal_club_sorulari?.length)
    b.push(blok.baslik("Journal club soruları"), ...d.journal_club_sorulari.map(blok.numara));
  return b.slice(0, 95);
}

const TIP_SECENEK = {
  kilavuz: "Kılavuz/Konsensus", meta_analiz: "Meta-analiz", rct: "RCT",
  prospektif: "Prospektif", diger: "Retrospektif/Diğer",
};
const urlOz = (u) => (u ? { url: u } : { url: null });

async function arsiveEkle(env, sohbet, pmid) {
  const onceki = await kvJson(env, `notion:${pmid}`);
  if (onceki) {
    return tg(env, "sendMessage", {
      chat_id: sohbet, parse_mode: "HTML",
      text: `📌 Bu makale zaten arşivde: <a href="${onceki.url}">Notion'da aç</a>`,
    });
  }
  const k = await detayHazirla(env, pmid, sohbet);
  if (!k) return;
  const { m, d } = k;
  const oy = (await kvJson(env, `oy:${pmid}`))?.oy;
  const ozellik = {
    "Başlık": { title: yazi(d.baslik_tr || m.baslik) },
    "Orijinal başlık": { rich_text: yazi(m.baslik) },
    "Dergi": { rich_text: yazi(m.tez_no ? `YÖK Tez · ${m.universite || ""} · Tez No ${m.tez_no}` : m.dergi) },
    "Kaynak": { select: { name: k.tam ? "Tam metin" : "Yalnızca özet" } },
    "Durum": { select: { name: "Okunacak" } },
    "PubMed": urlOz(kaynakBag(m).url),
    "DOI": urlOz(m.doi ? `https://doi.org/${m.doi}` : null),
  };
  if (m.alan) ozellik["Alan"] = { select: { name: m.alan.replace(", ", " - ") } };
  if (TIP_SECENEK[m.tip]) ozellik["Çalışma tipi"] = { select: { name: TIP_SECENEK[m.tip] } };
  if (m.toplam != null) ozellik["Puan"] = { number: m.toplam + (m.yz_puani || 0) };
  if (/^\d{4}$/.test(m.yil || "")) ozellik["Yıl"] = { number: Number(m.yil) };
  if (oy != null) ozellik["Oyum"] = { select: { name: oy ? "👍 Faydalı" : "👎 Değil" } };
  const sayfa = await notion(env, "pages", "POST", {
    parent: { database_id: env.NOTION_ARSIV_DB }, icon: { emoji: "📄" },
    properties: ozellik, children: detayBloklari(k),
  });
  await kvYaz(env, `notion:${pmid}`, { id: sayfa.id, url: sayfa.url }, 3650);
  return tg(env, "sendMessage", {
    chat_id: sohbet, parse_mode: "HTML",
    text: `📌 Okuma Arşivi'ne eklendi: <a href="${sayfa.url}">Notion'da aç</a>`,
  });
}

async function icerikAdayi(env, sohbet, pmid) {
  const onceki = await kvJson(env, `icerik:${pmid}`);
  if (onceki) {
    return tg(env, "sendMessage", {
      chat_id: sohbet, parse_mode: "HTML",
      text: `📸 Bu makale zaten İçerik Havuzu'nda: <a href="${onceki.url}">Notion'da aç</a>`,
    });
  }
  const k = await detayHazirla(env, pmid, sohbet);
  if (!k) return;
  const { m, d } = k;
  const sayfa = await notion(env, "pages", "POST", {
    parent: { database_id: env.NOTION_ICERIK_DB },
    properties: {
      "Başlık": { title: yazi(d.baslik_tr || m.baslik) },
      "Durum": { select: { name: "fikir" } },
      "Köken": { select: { name: "Literatür botu" } },
      "Kategori": { select: { name: "Bilimsel" } },
      "Eksen": { select: { name: "E3 Haber" } },
      "Kaynak linki": urlOz(m.doi ? `https://doi.org/${m.doi}` : kaynakBag(m).url),
      "Teyit gerekiyor": { checkbox: true },
      "Notlar": { rich_text: yazi(`${m.dergi} · ${m.tip_etiketi || ""} · ${m.alan || ""}. ${d.tek_cumle || ""}`) },
    },
    children: [
      blok.not("Literatür botundan içerik adayı. Aşağıdaki özet yapay zekâ tarafından çıkarıldı; yayın metni değildir, rakamlar makaleden teyit edilmeli."),
      ...detayBloklari(k).slice(1),
    ],
  });
  await kvYaz(env, `icerik:${pmid}`, { id: sayfa.id, url: sayfa.url }, 3650);
  return tg(env, "sendMessage", {
    chat_id: sohbet, parse_mode: "HTML",
    text: `📸 İçerik Havuzu'na "fikir" olarak eklendi: <a href="${sayfa.url}">Notion'da aç</a>`,
  });
}

// ------------------------------------------------------------- ❓ Soru sor
const SORU_TALIMATI = `Sen genel cerrahi alanında deneyimli bir akademisyensin.
Aşağıdaki makale hakkında yeni mezun bir hekimin sorusunu Türkçe yanıtla.
Kurallar:
- YALNIZCA verilen makale metnine dayan. Metinde cevap yoksa bunu açıkça söyle
  ("makalede belirtilmemiş") ve tahmin yürütme.
- Tıbbi terimleri İngilizce bırak, sayıları rakamla yaz.
- Kısa ve net ol (en fazla 8 cümle). İlgili bölümü belirt (Methods, Results vb.).`;

async function soruBaslat(env, sohbet, pmid) {
  const k = await kvJson(env, `detay:${pmid}`);
  await kvYaz(env, `soru:${sohbet}`, { pmid }, 1);
  return tg(env, "sendMessage", {
    chat_id: sohbet, parse_mode: "HTML",
    text: `❓ <b>${esc(k?.d?.baslik_tr || k?.m?.baslik || "Bu makale")}</b> hakkında sorunu yaz.\n` +
      `<i>Ör. "Dışlama kriterleri neydi?" · Bitirmek için /iptal</i>`,
    reply_markup: { force_reply: true, input_field_placeholder: "Sorunu yaz…" },
  });
}

async function soruCevapla(env, sohbet, pmid, soru) {
  await tg(env, "sendChatAction", { chat_id: sohbet, action: "typing" });
  const k = await detayHazirla(env, pmid, null, false);
  if (!k) return;
  let metin = env.ONBELLEK ? await env.ONBELLEK.get(`metin:${pmid}`) : "";
  if (!metin && k.tam) metin = await tamMetin(k.m.pmc);
  const girdi = `${SORU_TALIMATI}\n\n---\nBaşlık: ${k.m.baslik}\nDergi: ${k.m.dergi}\n\n` +
    `Özet:\n${k.m.ozet || "(yok)"}` + (metin ? `\n\nTAM METİN:\n${metin}` : "") +
    `\n\n---\nSORU: ${soru}`;
  const { veri: c } = await yz(env, girdi, {
    type: "OBJECT", properties: { cevap: { type: "STRING" } }, required: ["cevap"],
  });
  const uyari = metin ? "" : "\n\n<i>⚠️ Tam metin açık değil; cevap yalnızca özete dayanıyor.</i>";
  await kvYaz(env, `soru:${sohbet}`, { pmid }, 1); // oturumu uzat
  return tg(env, "sendMessage", {
    chat_id: sohbet, parse_mode: "HTML",
    text: `💬 ${esc(c.cevap)}${uyari}\n\n<i>Başka sorun varsa yaz · bitirmek için /iptal</i>`,
  });
}

// ------------------------------------------------------------ güncellemeler
async function ekranGoster(env, sohbet, ekran, mesajId) {
  const govde = {
    chat_id: sohbet, text: ekran.metin, parse_mode: "HTML",
    link_preview_options: { is_disabled: true },
    reply_markup: { inline_keyboard: ekran.klavye },
  };
  if (mesajId) {
    const j = await tg(env, "editMessageText", { ...govde, message_id: mesajId });
    if (j.ok || String(j.description || "").includes("not modified")) return;
  }
  await tg(env, "sendMessage", govde);
}

async function hataBildir(env, sohbet, is, e) {
  console.log(is, "hatası", e.stack || e);
  await tg(env, "sendMessage", { chat_id: sohbet, text: `⚠️ ${is} yapılamadı: ${e.message}` });
}

async function guncellemeIsle(env, u) {
  const kimden = u.message?.from || u.callback_query?.from;
  const sohbet = u.message?.chat.id ?? u.callback_query?.message?.chat.id;
  if (!kimden || !sohbet) return;

  if (!env.IZINLI_KULLANICI) {
    await tg(env, "sendMessage", {
      chat_id: sohbet,
      text: `🔧 Kurulum modu\nTelegram kullanıcı numaran: ${kimden.id}\n` +
        `Bu numarayı Cloudflare'de IZINLI_KULLANICI değişkenine yaz.`,
    });
    return;
  }
  if (String(kimden.id) !== String(env.IZINLI_KULLANICI)) return; // yabancılara sessiz

  if (u.callback_query) {
    const q = u.callback_query;
    const veri = q.data || "";
    const mesajId = q.message?.message_id;
    const [tur, ...kalan] = veri.split(":");

    if (tur === "d") {
      await tg(env, "answerCallbackQuery", {
        callback_query_id: q.id, text: "Ayrıntılı özet hazırlanıyor… (10–30 sn)",
      });
      try {
        const m = makaleBul(await haftaVerisi(env), kalan[0]);
        if (m) await ilgiKaydet(env, m, "d");
      } catch (e) {
        console.log("ilgi hatası", e.message); // ilgi kaydı ayrıntılı özeti engellemesin
      }
      try {
        await detayGonder(env, sohbet, kalan[0]);
      } catch (e) {
        if (env.ONBELLEK) await env.ONBELLEK.delete(`kilit:${kalan[0]}`);
        await hataBildir(env, sohbet, "Ayrıntılı özet", e);
      }
      return;
    }
    if (tur === "o") return oyVer(env, q, kalan[1], Number(kalan[0]));
    if (tur === "n" || tur === "i") {
      if (!env.NOTION_TOKEN) {
        return tg(env, "answerCallbackQuery", {
          callback_query_id: q.id, show_alert: true,
          text: "Notion bağlantısı henüz kurulmadı (NOTION_TOKEN eksik).",
        });
      }
      await tg(env, "answerCallbackQuery", { callback_query_id: q.id, text: "Notion'a ekleniyor…" });
      try {
        return tur === "n" ? await arsiveEkle(env, sohbet, kalan[0]) : await icerikAdayi(env, sohbet, kalan[0]);
      } catch (e) {
        return hataBildir(env, sohbet, tur === "n" ? "Arşive ekleme" : "İçerik Havuzu'na ekleme", e);
      }
    }
    if (tur === "s") {
      await tg(env, "answerCallbackQuery", { callback_query_id: q.id });
      return soruBaslat(env, sohbet, kalan[0]);
    }

    await tg(env, "answerCallbackQuery", { callback_query_id: q.id });
    if (veri === "h") return ekranGoster(env, sohbet, gundemMenuEkrani(await gundemVerisi(env)), mesajId);
    if (tur === "h") return ekranGoster(env, sohbet, haberBolumEkrani(await gundemVerisi(env), kalan[0]), mesajId);
    if (veri === "w") return ekranGoster(env, sohbet, dunyaMenuEkrani(await dunyaVerisi(env)), mesajId);
    if (tur === "w") return ekranGoster(env, sohbet, dunyaBolumEkrani(await dunyaVerisi(env), kalan[0]), mesajId);
    const hafta = await haftaVerisi(env);
    if (veri === "m") return ekranGoster(env, sohbet, menuEkrani(hafta), mesajId);
    if (veri === "g") {
      await ekranGoster(env, sohbet, oneCikanlarEkrani(hafta), mesajId);
      return gosterildi(env, hafta.gundem);
    }
    if (tur === "a") {
      await ekranGoster(env, sohbet, alanEkrani(hafta, kalan[0]), mesajId);
      const a = hafta.alanlar?.[kalan[0]];
      return gosterildi(env, a?.makaleler, a?.ad); // Türk dergisi ve tez sabit satır: sayılmaz
    }
    return;
  }

  const metin = (u.message.text || "").trim();
  if (metin.startsWith("/iptal")) {
    if (env.ONBELLEK) await env.ONBELLEK.delete(`soru:${sohbet}`);
    return tg(env, "sendMessage", { chat_id: sohbet, text: "Tamam, soru modu kapandı." });
  }
  if (metin.startsWith("/istatistik")) return istatistikGonder(env, sohbet);

  // Soru modundaysa, komut olmayan metin bir sorudur
  const bekleyen = !metin.startsWith("/") && (await kvJson(env, `soru:${sohbet}`));
  if (bekleyen && metin) {
    try {
      return await soruCevapla(env, sohbet, bekleyen.pmid, metin);
    } catch (e) {
      return hataBildir(env, sohbet, "Soruyu yanıtlama", e);
    }
  }

  if (metin.startsWith("/gundem")) return ekranGoster(env, sohbet, gundemMenuEkrani(await gundemVerisi(env)));
  if (metin.startsWith("/dunya")) return ekranGoster(env, sohbet, dunyaMenuEkrani(await dunyaVerisi(env)));
  const hafta = await haftaVerisi(env);
  if (metin.startsWith("/onecikanlar")) {
    await ekranGoster(env, sohbet, oneCikanlarEkrani(hafta));
    return gosterildi(env, hafta.gundem);
  }
  return ekranGoster(env, sohbet, menuEkrani(hafta));
}

// ------------------------------------------------------------------ giriş
// Gizli değer karşılaştırması: süreye bakarak tahmin edilemesin; boş/eksik değer hiçbir zaman eşleşmez
function gizliEsit(a, b) {
  if (typeof a !== "string" || typeof b !== "string" || !b) return false;
  const x = new TextEncoder().encode(a), y = new TextEncoder().encode(b);
  let fark = x.length ^ y.length;
  for (let i = 0; i < y.length; i++) fark |= (x[i] ?? 0) ^ y[i];
  return fark === 0;
}

export { sayiDenetimi, esc, veriOnbellegi, telegramBekleme }; // test için

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    KOK = url.origin;

    // Listedeki PubMed bağlantısı: açılan makaleyi kaydet, PubMed'e yönlendir
    const git = url.pathname.match(/^\/git\/(\d{1,9})$/);
    if (git) {
      const pmid = git[1];
      // Bağlantı önizleyicileri (Telegram vb.) tıklama sayılmaz; yalnızca bu haftanın listesindeki
      // makaleler kaydedilir (adres herkese açık, dışarıdan rastgele kayıt yazılamasın)
      const ua = request.headers.get("user-agent") || "";
      if (!/bot|preview|crawler|spider|facebookexternalhit/i.test(ua)) {
        const is = haftaVerisi(env)
          .then((v) => { const m = makaleBul(v, pmid); return m && ilgiKaydet(env, m, "p"); })
          .catch((e) => console.log("ilgi hatası", e.message));
        if (ctx?.waitUntil) ctx.waitUntil(is); else await is;
      }
      return Response.redirect(pubmedLink(pmid), 302);
    }

    // Tek seferlik kurulum: tarayıcıda /kurulum?anahtar=WEBHOOK_SECRET aç
    if (url.pathname === "/kurulum") {
      // Ayrı anahtar: adresteki değer tarayıcı geçmişine ve Worker günlüklerine düşer, WEBHOOK_SECRET'ı açığa
      // çıkarmasın. KURULUM_ANAHTARI tanımlı değilse bu yol kapalıdır; kurulumdan sonra silinebilir.
      if (!env.KURULUM_ANAHTARI || url.searchParams.get("anahtar") !== env.KURULUM_ANAHTARI)
        return new Response("Yetkisiz", { status: 403 });
      const w = await tg(env, "setWebhook", {
        url: `${url.origin}/telegram`, secret_token: env.WEBHOOK_SECRET,
        allowed_updates: ["message", "callback_query"], drop_pending_updates: true,
      });
      const k = await tg(env, "setMyCommands", {
        commands: [
          { command: "start", description: "Alan menüsü" },
          { command: "gundem", description: "Haberler ve gelişmeler (perşembe)" },
          { command: "dunya", description: "Dünya brifingi: ABD, Çin, dünya (cumartesi)" },
          { command: "onecikanlar", description: "Haftanın en yüksek puanlı makaleleri" },
          { command: "istatistik", description: "Oylarının özeti" },
          { command: "iptal", description: "Soru modunu kapat" },
        ],
      });
      return new Response(
        (w.ok && k.ok ? "✅ Kurulum tamam. Telegram'da botuna /start yaz.\n\n" : "❌ Sorun var:\n\n") +
          JSON.stringify({ webhook: w, komutlar: k }, null, 2),
        { headers: { "content-type": "text/plain; charset=utf-8" } });
    }

    // Haftalık hazırlık (GitHub Actions) oyları buradan okur.
    // BOT_ANAHTAR tanımlıysa yalnızca o geçerli; tanımlı değilse eski davranış (WEBHOOK_SECRET) sürer.
    if (url.pathname === "/geri-bildirim") {
      if (!gizliEsit(request.headers.get("X-Bot-Anahtar"), env.BOT_ANAHTAR || env.WEBHOOK_SECRET))
        return new Response("Yetkisiz", { status: 403 });
      return Response.json(await oylariListele(env));
    }
    if (url.pathname === "/ilgi") {
      if (!gizliEsit(request.headers.get("X-Bot-Anahtar"), env.BOT_ANAHTAR || env.WEBHOOK_SECRET))
        return new Response("Yetkisiz", { status: 403 });
      return Response.json(await ilgileriListele(env));
    }

    if (url.pathname === "/telegram" && request.method === "POST") {
      if (!gizliEsit(request.headers.get("X-Telegram-Bot-Api-Secret-Token"), env.WEBHOOK_SECRET))
        return new Response("Yetkisiz", { status: 403 });
      const u = await request.json();
      // Süre bütçesi isteğin başından sayılır (bkz. IS_TOPLAM_SURE)
      const bekleme = telegramBekleme(env);
      const bitis = Date.now() + (ctx?.waitUntil
        ? Math.min(IS_TOPLAM_SURE, bekleme + WAITUNTIL_PAYI - 6000) : IS_TOPLAM_SURE);
      const isEnv = Object.assign(Object.create(env), { IS_BITIS: bitis });
      let bitti = false;
      const is = guncellemeIsle(isEnv, u).catch((e) => console.log("hata", e.stack || e))
        .finally(() => { bitti = true; });
      if (!ctx?.waitUntil) { await is; return new Response("ok"); }
      // Bekçi: iş süreyi aşıp kesilmek üzereyse kullanıcı sessiz kalmasın
      const kimden = (u.message?.from || u.callback_query?.from)?.id;
      const sohbet = u.message?.chat?.id ?? u.callback_query?.message?.chat?.id;
      const bekci = new Promise((ok) => AbortSignal.timeout(Math.max(0, bitis - Date.now() + 2000))
        .addEventListener("abort", ok, { once: true }))
        .then(async () => {
          if (bitti || !sohbet || !env.IZINLI_KULLANICI || String(kimden) !== String(env.IZINLI_KULLANICI)) return;
          const pmid = (u.callback_query?.data || "").match(/^d:(.+)$/)?.[1];
          if (pmid && env.ONBELLEK) await env.ONBELLEK.delete(`kilit:${pmid}`);
          await tg(env, "sendMessage", { chat_id: sohbet,
            text: "⚠️ Yapay zekâ şu an yanıt vermiyor (süre doldu). Birkaç dakika sonra tekrar dene." });
        }).catch((e) => console.log("bekçi hatası", e.message));
      // İş arka planda sürer. Kısa işler (menü, liste) bitene kadar beklenir; uzun süren yapay zekâ
      // işinde Telegram en geç TELEGRAM_BEKLEME_SN (0–25, varsayılan 20) sonra "ok" alır, böylece Telegram
      // bağlantıyı kesip işi öldürmez ve aynı güncellemeyi yeniden göndermez.
      ctx.waitUntil(Promise.race([is, bekci]));
      if (bekleme > 0) {
        const sinyal = AbortSignal.timeout(bekleme);
        await Promise.race([is, new Promise((ok) => sinyal.addEventListener("abort", ok, { once: true }))]);
      }
      return new Response("ok");
    }

    return new Response("Cerrahi Literatür Botu çalışıyor.");
  },
};
