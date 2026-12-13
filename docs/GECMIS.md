# Geliştirme geçmişi

> **Not (14 Ekim 2026):** Bu dosya eski kopyadan (`Belgeler\cerrahi-literatur-botu-ESKI`, 29 Eylül 2026) taşındı ve o tarihten sonra güncellenmedi. Çelişki olursa `README.md`, kod ve `git log` geçerlidir.

Depodaki commit'lerden derlendi (en eskiden en yeniye). Hepsi 29 Eylül 2026. "Haftalık liste" commit'leri GitHub Actions'ın deneme çalıştırmalarıdır ve burada ayrıca listelenmedi.

## İlk sürüm
- Kaynak motoru (PubMed), özetleyici (Gemini), Telegram botu (Cloudflare Worker) ve haftalık iş akışı.

## Kararlılık ve Gemini
- Gemini model varsayılanı belirlendi; Transplantasyon ve MIS alanlarında isabet artırıldı; tarama sınırı eklendi.
- Worker günlükleri (Observability) açıldı.
- İş akışı, sonucu kaydetmeden önce depodaki yeni değişiklikleri çekecek şekilde düzeltildi.
- Gemini: RetryInfo'ya göre bekleme, günlük kota ve hata mesajları, canlı log.
- Gemini yoğunken yedek modellere geçiş (hem Python hem bot). Zincir: gemini-flash-latest → gemini-flash-lite-latest → gemini-2.5-flash → gemini-2.5-flash-lite.

## Özet kalitesi ve seçim
- Özet talimatı: sayılar rakamla, etki büyüklüğü zorunlu.
- Deneme çalıştırmalarının Türk dergisi kayıtları sıfırlandı.
- Geniş kapsamlı dergiler bir alana otomatik girmez; PubMed geçici hatalarında yeniden deneme.

## 1. grup iyileştirmeler
- Cerrahi ilgi filtresi, Acil Cerrahi için TJTES, ayrıntılı özet önbelleği (KV).
- Aynı hafta için Türk dergisi seçimleri sıfırlandı.
- Cerrahi ilgi ölçütü daha katı hale getirildi, aday sayısı 12'ye çıktı; travma terimleri düzeltildi.
- Göz, jinekoloji, üroloji ve baş-boyun makaleleri dışlandı.

## 2. grup iyileştirmeler
- Geri bildirim (👍/👎), Notion Okuma Arşivi, İçerik Havuzu köprüsü, soru sorma, kişisel puan.
- Test: Türk dergisi tuşu olduğunda da geçsin.
- Ayrıntılı özet: PICO alanları için net talimat. (Son commit: 4379ce9)

## Gemini yoğunken bot sessiz kalıyordu (28 Kasım 2026)
- Belirti: Gemini 503 "high demand" verdiğinde bot isteklere hiç yanıt vermiyordu; Telegram ~60 sn sonra bağlantıyı kesince iş ölüyordu.
- `/telegram`: iş `ctx.waitUntil` ile arka planda sürer; Telegram en geç 20 sn içinde "ok" alır (kısa işler bitene kadar beklenir). Cloudflare `waitUntil` yanıttan sonra en çok ~30 sn çalıştığı için tam "hemen dön" yerine bu karma yol seçildi.
- Yapay zekâ çağrılarına süre sınırı: Gemini 22 sn, Groq 15 sn, Workers AI 25 sn; toplam 40 sn. Zaman aşımı aynı modeli tekrar denemez.
- Bir Gemini modeli 500/503 ya da zaman aşımı verirse kalan Gemini modelleri sona atılır, önce Groq (anahtar varsa) ve Workers AI denenir. 429'da (dakika kotası) aynı model bir kez daha denenir.
- Denetim sonrası: süre bütçesi isteğin başından sayılır (en çok 44 sn; yapay zekâ zinciri 3 sn önce durur). PubMed/EuropePMC/NCBI isteklerine 5 sn sınır. Süre aşılırsa bekçi kullanıcıya "yanıt vermiyor" der ve kilidi kaldırır. Soru-cevapta ayrıntılı özet yoksa yapay zekâ ikinci kez çağrılmaz, kullanıcı önce 📄'ye yönlendirilir. `TELEGRAM_BEKLEME_SN` 0–25 aralığına sıkıştırılır.

## Ayrıntılı özet kilidi takılı kalıyordu (13 Aralık 2026)
- Belirti: 📌 Arşive ekle ya da 📸 İçerik adayı sırasında yapay zekâ hata verirse makalenin kilidi 2 dk kalıyordu; bu sürede tekrar basınca bot hiçbir şey söylemiyordu.
- `detayHazirla`: kilit artık her durumda (`finally`) kaldırılır. Makale zaten hazırlanıyorsa kullanıcıya "şu an hazırlanıyor, birkaç saniye sonra tekrar dene" denir.
- Test: `sahte_test.mjs` 24d bölümü.
