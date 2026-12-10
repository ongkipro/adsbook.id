/**
 * The marketing site's copy (T-40, PR-25), Indonesian, written to the
 * `copywriting` rules: only facts the product and its contracts hold. Each
 * claim names where it comes from, so a change in the product shows here.
 * Screenshots are of the local demo store (demo data), captured 2026-11-16.
 */

/**
 * A product screenshot. Every proof is a phone capture: sellers run their
 * store from a phone, and a phone screen stays readable at any page width
 * (desktop captures shrank to unreadable text in a half-width column).
 */
import { LEAD_RETENTION_DAYS } from "../../lib/lead-follow-up.ts";

export type Shot = { src: string; alt: string; width: number; height: number; kind: "phone" };

export const SHOTS = {
  form: { src: "/platform/site/form.webp", alt: "Form order COD di HP: pilih varian, isi nama, nomor WhatsApp dan alamat, lalu ringkasan pesanan", width: 780, height: 1766, kind: "phone" },
  product: { src: "/platform/site/product.webp", alt: "Halaman produk toko di HP: nama produk, harga mulai dan pilihan varian", width: 780, height: 660, kind: "phone" },
  thanks: { src: "/platform/site/thanks.webp", alt: "Halaman pesanan berhasil dibuat yang dilihat pembeli setelah mengisi form", width: 780, height: 880, kind: "phone" },
  orders: { src: "/platform/site/orders.webp", alt: "Pesanan baru di admin: menunggu konfirmasi, dengan risiko RTS penerima belum dinilai", width: 780, height: 555, kind: "phone" },
  shipping: { src: "/platform/site/shipping.webp", alt: "Pesanan yang dirilis ke Mengantar di admin, dengan kurir dan nomor resinya", width: 780, height: 520, kind: "phone" },
  meta: { src: "/platform/site/meta.webp", alt: "Status pencocokan data hash SHA-256 dan deduplikasi event_id browser dan server di admin", width: 706, height: 230, kind: "phone" },
  payments: { src: "/platform/site/payments.webp", alt: "Pengaturan metode pembayaran di admin: COD dan AutoLaris untuk QRIS dan VA, keduanya aktif", width: 780, height: 770, kind: "phone" },
  access: { src: "/platform/site/access.webp", alt: "Akses pengguna di admin: jumlah akun owner, admin, advertiser dan customer service", width: 780, height: 620, kind: "phone" },
  setup: { src: "/platform/site/setup.webp", alt: "Checklist setup toko baru dengan langkah wajib sebelum toko menerima pesanan", width: 780, height: 1280, kind: "phone" },
} satisfies Record<string, Shot>;

/** `buyer`/`seller` are the deeper /cara-kerja view of the same step. */
export type Step = { id: string; label: string; title: string; text: string[]; shot: Shot; buyer: string; seller: string };

/** The five steps of one order — the home page's proof (DESIGN.md C2/C3). */
export const STEPS: Step[] = [
  {
    id: "iklan",
    label: "Iklan",
    title: "Klik iklan mendarat di halaman toko Anda",
    text: [
      "Arahkan iklan ke halaman produk atau landing page toko. Toko langsung aktif di alamat nama-toko.adsbook.my.id, atau di domain Anda sendiri.",
      // middleware.ts: click-id cookie, Max-Age 90 days.
      "Click ID Meta, Google, dan TikTok serta UTM dari platform iklan mana pun disimpan 90 hari, jadi pesanan yang datang belakangan tetap tersambung ke campaign-nya.",
    ],
    shot: SHOTS.product,
    buyer: "Mengklik iklan dan membuka halaman produk atau landing page Anda.",
    seller: "Memasang link halaman di iklan (Link UTM untuk platform mana pun), lalu Pixel Meta, tag Google, dan TikTok Pixel di admin.",
  },
  {
    id: "form",
    label: "Form COD",
    title: "Pembeli isi form singkat, pesanan langsung tercatat",
    text: [
      "Nama, nomor WhatsApp, alamat, lalu kirim. Harga dan berat selalu diambil dari data produk di server, bukan dari browser pembeli.",
      "Bayar di tempat (COD), atau QRIS dan virtual account lewat akun AutoLaris Anda.",
    ],
    shot: SHOTS.thanks,
    buyer: "Memilih varian, mengisi nama, WhatsApp dan alamat. Untuk QRIS atau VA, langsung diarahkan ke pembayaran.",
    seller: "Tidak perlu apa-apa: pesanan tercatat sendiri, termasuk form yang tidak selesai sebagai lead.",
  },
  {
    id: "pesanan",
    label: "Pesanan masuk",
    title: "Semua pesanan menunggu keputusan Anda",
    text: [
      // AGENTS §3: checkout never dispatches; orders land as pending.
      "Pesanan masuk dengan status menunggu. Tidak ada yang langsung dikirim: Anda atau tim CS memeriksa alamat dan risiko penerima, lalu memutuskan.",
      `Form yang tidak selesai tersimpan sebagai lead untuk ditindaklanjuti CS, lalu terhapus sendiri setelah ${LEAD_RETENTION_DAYS} hari.`,
    ],
    shot: SHOTS.orders,
    buyer: "Menunggu konfirmasi dari CS Anda lewat WhatsApp.",
    seller: "Memeriksa alamat dan risiko RTS penerima, menghubungi pembeli bila perlu, lalu memproses pesanan.",
  },
  {
    id: "kirim",
    label: "Kirim kurir",
    title: "Rilis ke kurir dari admin, resi tersimpan",
    text: [
      "Kirim pesanan lewat akun Mengantar Anda, satu per satu atau sekaligus. Resi, jadwal pickup dan status kiriman tersimpan di pesanan.",
    ],
    shot: SHOTS.shipping,
    buyer: "Bisa membuka status pesanannya lewat link dari toko Anda.",
    seller: "Merilis pesanan ke Mengantar, lalu menjadwalkan pickup atau mengantar ke counter.",
  },
  {
    id: "purchase",
    label: "Konversi tercatat",
    title: "Pengiriman konversi dari server tidak bergantung pada halaman terima kasih",
    text: [
      // ADR-036: every Purchase-qualifying order is sent from the server.
      "Jika integrasi Meta aktif, event Purchase dari server memakai event_id yang sama dengan Pixel di browser agar Meta bisa mengenali keduanya sebagai satu pembelian.",
      "Google Ads dan TikTok punya integrasi konversi tersendiri. Untuk kampanye lain, gunakan link UTM agar sumber kunjungan dapat dicatat di Analitik.",
    ],
    shot: SHOTS.meta,
    buyer: "Tidak perlu membuka halaman terima kasih agar server dapat mengirim konversi.",
    seller: "Untuk integrasi yang aktif, konversi COD dipicu saat pesanan dibuat; QRIS dan VA saat pembayaran lunas.",
  },
];

/**
 * Option A (ADR-041), the same cycles `src/platform/billing.ts` bills; the
 * limits are the plan row (PLATFORM_DB.plans, migration 0005). No number here
 * that the product does not enforce.
 */
export const PLANS = [
  { code: "1m", label: "1 Bulan", price: "Rp149.000", period: "30 hari", note: "Fleksibel, perpanjang tiap bulan" },
  { code: "3m", label: "3 Bulan", price: "Rp399.000", period: "90 hari", note: "Hemat Rp48.000" },
  { code: "6m", label: "6 Bulan", price: "Rp759.000", period: "180 hari", note: "Hemat Rp135.000" },
  { code: "12m", label: "1 Tahun", price: "Rp1.490.000", period: "365 hari", note: "Bayar 10 bulan, gratis 2 bulan", best: true },
] as const;

/** ADR-043: every plan price is before PPN; the gateway's fee is the platform's. */
export const PLAN_TAX_NOTE = "Harga belum termasuk PPN 11%. Tanpa biaya admin pembayaran: total sama di QRIS dan Virtual Account.";

export const PLAN_POINTS = [
  "1 toko di nama-toko.adsbook.my.id, plus 1 domain sendiri",
  "Analitik sumber dan kampanye berdasarkan parameter UTM yang tercatat",
  "Integrasi konversi Meta, Google Ads, dan TikTok dengan mekanisme pelacakan masing-masing",
  "0% potongan per transaksi: uang pembeli langsung ke akun Anda",
  "Produk dan pesanan tanpa batas; 60 unggahan foto dan 20 draf AI per jam",
];

export const PREVIEW = {
  title: "Gratis sampai siap beriklan",
  text: "Daftar tanpa biaya awal. Mode Preview tidak dibatasi waktu: di sana Anda bisa menyiapkan produk, landing page, gudang, dan pengaturan pixel, lalu melihat toko seperti pembeli melihatnya. Pesanan pembeli, sinyal iklan, AI, dan domain sendiri aktif begitu langganan dibayar.",
  payment: "Bayar langganan dengan QRIS atau Virtual Account (BCA, Mandiri, BNI, BRI, Permata). Tagihan berisi harga paket ditambah PPN 11%, tanpa biaya admin pembayaran. Perpanjangan menambah hari dari tanggal berakhir, jadi sisa hari tidak hilang.",
  grace: "Masa tenggang 48 jam berlaku setelah langganan berbayar jatuh tempo: toko tetap jalan agar iklan aktif tidak terhenti mendadak. Setelah itu pesanan dan iklan dijeda, data toko tetap aman, dan Anda tetap bisa masuk ke admin untuk memperpanjang.",
  fees: "Biaya kurir dan pembayaran pembeli ditagih Mengantar dan AutoLaris langsung ke akun Anda.",
};

export type Faq = { q: string; a: string };

export const FAQ_SHORT: Faq[] = [
  { q: "Bagaimana Hybrid Form menangani klik dari provinsi di luar area COD?", a: "Saat Hybrid Form aktif, pembeli di provinsi tempat COD tersedia mendapat form COD singkat. Pengunjung dari provinsi yang Anda kecualikan (bawaannya antara lain Papua, Maluku, dan NTT; daftarnya bisa Anda ubah) mendapat form lengkap non-COD dengan QRIS atau Virtual Account dan ongkir per kecamatan, dan COD ke provinsi itu juga ditolak di server. Dari area tersebut, event Purchase hanya terkirim untuk pesanan yang sudah lunas." },
  { q: "Apa bedanya tracking 1:1 di sini dengan memasang Pixel atau CAPI biasa?", a: "Pixel bergantung pada browser pembeli. Meta dan TikTok dapat mengenali event pembelian yang sama dari browser dan server lewat event_id. Google Ads memakai tag konversi dan pengiriman konversi offline. Pengiriman dari server tidak menjamin setiap pesanan diatribusikan ke iklan; hasilnya bergantung pada data pencocokan dan aturan platform iklan." },
  { q: "Benarkah 0% potongan transaksi QRIS/VA dan tanpa kuota order bulanan?", a: "Benar. COD dicairkan oleh Mengantar, sedangkan QRIS dan Virtual Account oleh AutoLaris, langsung ke akun milik Anda sendiri. adsbook.id tidak memegang dana penjualan, tidak memotong persentase per transaksi, dan tidak membatasi jumlah order maupun produk." },
  { q: "Bisa menyiapkan dan review tampilan toko gratis sebelum bayar?", a: "Bisa, tanpa biaya awal dan tanpa batas waktu persiapan, di Mode Preview. Setelah toko siap menerima pesanan dari iklan, aktifkan langganan mulai Rp149.000 per bulan atau Rp1.490.000 per tahun (bayar 10 bulan, gratis 2 bulan). Harga belum termasuk PPN 11%." },
  { q: "Apakah satu toko dapat domain sendiri, dan bagaimana tracking TikTok Ads?", a: "Setiap langganan mencakup satu toko dan satu domain sendiri dengan SSL otomatis. Untuk TikTok Ads, isi Pixel ID dan Events API Access Token di admin: ttclid disimpan 90 hari, dan CompletePayment dikirim dari browser dan server dengan event_id yang sama, yaitu nomor pesanan. Untuk platform iklan lain, buat link campaign di menu Link UTM." },
];

export const FAQ_MORE: Faq[] = [
  { q: "Bagaimana ini membantu ROAS, dan amankah untuk akun iklan saya?", a: "Algoritma platform iklan mengoptimasi campaign dari konversi yang ia terima. Saat event yang bocor tertutup dan konversi ganda berhenti, budget tidak lagi mengalir ke campaign yang hanya tampak menjual, dan Anda bisa menaikkan budget campaign yang terbukti menghasilkan pesanan. Hasil ROAS tetap ditentukan produk, iklan, dan pasar Anda. Event dikirim ke Pixel dan akun iklan milik Anda sendiri, lewat API resmi Meta, Google, dan TikTok." },
  { q: "Apa saja yang perlu disiapkan?", a: "Satu produk dengan harga dan berat, gudang utama dengan alamat pickup, dan API key Mengantar. Sampai semua langkah wajib selesai, pembeli melihat halaman \"Toko belum siap\" dan belum bisa memesan." },
  { q: "Apa yang terjadi kalau langganan habis?", a: "Toko tetap jalan 48 jam setelah jatuh tempo. Setelah itu pesanan, iklan, dan AI dijeda, data toko tetap utuh, dan Anda tetap bisa masuk ke admin untuk memperpanjang; toko langsung aktif lagi begitu pembayaran masuk." },
  { q: "Bayar langganan pakai apa?", a: "QRIS atau Virtual Account BCA, Mandiri, BNI, BRI, dan Permata, langsung dari menu Langganan di admin toko." },
  { q: "Siapa pemilik data pembeli?", a: "Anda. Kami memprosesnya hanya untuk menjalankan toko Anda. Data tiap toko terpisah dan bisa Anda ekspor dari admin." },
  { q: "Apakah ada aplikasi yang harus dipasang?", a: "Tidak. Toko dan admin berjalan di browser, termasuk di HP." },
  { q: "Bisa dipakai bersama tim?", a: "Bisa. Tambahkan akun untuk admin, advertiser, dan customer service; tiap peran hanya melihat menu yang ia perlukan." },
  { q: "Kalau pembeli tidak membuka halaman terima kasih, apakah konversinya hilang?", a: "Untuk integrasi yang aktif, server mengirim event pembelian saat pesanan COD dibuat atau pembayaran nontunai lunas. Pengiriman ini tidak bergantung pada halaman terima kasih, tetapi penerimaan dan atribusi tetap ditentukan oleh platform iklan." },
  { q: "Saya beriklan di TikTok atau platform lain. Apakah tercatat?", a: "Ya. TikTok Ads punya halaman sendiri di admin: Pixel dan Events API mengirim ViewContent, AddToCart, InitiateCheckout, dan CompletePayment dengan event_id yang sama dari browser dan server. Platform lain tercatat lewat Link UTM per source dan campaign di Analitik. Event konversi dari server dikirim ke Meta, Google Ads, dan TikTok." },
  { q: "Bagaimana kalau saya ingin berhenti?", a: "Minta penghapusan toko dari admin. Data toko dihapus 30 hari setelah permintaan; selama itu Anda masih bisa membatalkannya." },
  { q: "Di mana data toko disimpan?", a: "Setiap toko punya database sendiri, diutamakan berada di Asia-Pasifik, dengan backup harian; pemrosesan dapat berlangsung di jaringan edge global penyedia infrastruktur kami. Nama penyedia dan rinciannya ada di Kebijakan Privasi." },
];

/** The setup steps a new store sees (the readiness predicate, T-38), for the closing band. */
// The required steps a physical store still owes after signup (src/lib/setup-checklist.ts, Entry 333).
export const SETUP_STEPS = ["Tambah produk pertama", "Lengkapi gudang utama", "Tambahkan rekening bank"];
/** What signup already completes (identity, couriers on, COD on, rates on adsbook.id's account per ADR-045). */
export const SETUP_DONE = "Nama toko, kurir, COD, dan ongkir (tarif standar adsbook.id) sudah siap sejak Anda mendaftar. API key Mengantar sendiri bisa disimpan kapan saja.";

/**
 * One vocabulary for every page (2026-11-17 site pass): the promise is
 * "presisi" — one order, one Purchase — and every page says it the same way.
 * Each pillar is a fact the product holds today (content/adsbook-id-sales-lp/
 * features.md §2, checked against the code). The home shows the pillars short;
 * /fitur shows them in full, with their screen or their numbers. Infrastructure
 * figures are the provider's published ones, named without the vendor.
 */
export type Pillar = {
  id: string;
  label: string;
  title: string;
  summary: string;
  points: string[];
  shot?: Shot;
  specs?: Array<{ value: string; label: string }>;
};

export const PILLARS: Pillar[] = [
  {
    id: "sinyal",
    label: "Server tracking 1:1",
    title: "Pelacakan konversi dari browser dan server",
    summary: "Meta dan TikTok memakai event_id yang sama untuk deduplikasi. Google Ads memakai tag dan pengiriman konversi offline. Kampanye lain dapat dicatat lewat UTM.",
    points: [
      // src/lib/click-ids.ts: a later UTM-only visit (a WhatsApp follow-up link) keeps the stored click id.
      "First-party click ID 90 hari: Meta, Google, dan TikTok (ttclid), plus UTM platform lain; link follow-up WhatsApp dari CS tidak menghapusnya",
      // src/lib/meta-identity.ts: ph (08 → 628), fn, ln, ct, st, zp, country, external_id.
      "8 data pembeli di-hash SHA-256 sebelum dikirim: nomor WhatsApp dinormalkan ke 628, nama, kota, provinsi, kode pos, negara, dan ID pengunjung",
      "Deduplikasi 1:1: Meta Pixel dan Conversions API, TikTok Pixel dan Events API, dengan event_id yang sama; Google Ads menerima conversion tag dan offline conversion dari pesanan nyata",
      "Untuk integrasi yang aktif: COD saat pesanan dibuat, QRIS dan VA saat lunas. Pengiriman dari server tidak bergantung pada halaman terima kasih.",
    ],
    shot: SHOTS.meta,
  },
  {
    id: "form",
    label: "Hybrid Form & lead CS",
    title: "Form per provinsi, pencarian kecamatan instan, dan lead yang tidak hilang",
    summary: "Area COD mendapat form singkat, provinsi yang dikecualikan diarahkan ke QRIS/VA, dan form yang tidak selesai masuk antrean follow-up CS.",
    points: [
      "Hybrid Form per provinsi: form COD singkat di area COD, form non-COD (QRIS/VA + ongkir) di provinsi yang Anda kecualikan",
      "Pencarian 7.285 kecamatan langsung di browser, tanpa menunggu server; form bisa dipasang di halaman toko, landing page, atau situs lain",
      "Harga, varian, dan berat selalu diambil dari server toko, tidak bisa diubah dari browser pembeli",
      "Form yang tidak selesai masuk Pesanan Tertinggal; hingga 10 nomor WhatsApp CS bergiliran otomatis",
    ],
    shot: SHOTS.form,
  },
  {
    id: "kirim",
    label: "Kontrol RTS",
    title: "Cek risiko RTS penerima sebelum paket dikirim",
    summary: "Semua pesanan masuk dengan status menunggu; gudang di provinsi pembeli dipakai lebih dulu, dari hingga 10 gudang.",
    points: [
      "Tidak ada pesanan yang terkirim sendiri: semua masuk sebagai menunggu",
      "Cek risiko RTS penerima sebelum dikirim",
      "Rilis ke kurir satu per satu atau sekaligus; resi dan pickup di satu halaman",
      "Hingga 10 gudang: gudang di provinsi pembeli dipakai lebih dulu",
    ],
    shot: SHOTS.orders,
  },
  {
    id: "uang",
    label: "0% biaya transaksi",
    title: "Dana cair langsung ke akun Anda, tanpa kuota order",
    summary: "COD lewat Mengantar, QRIS dan VA lewat AutoLaris atas nama Anda sendiri. Kami tidak memotong per transaksi.",
    points: [
      "0% potongan per transaksi dari adsbook.id dan tanpa batasan kuota order bulanan",
      "COD lewat Mengantar, QRIS dan Virtual Account lewat AutoLaris, keduanya akun Anda",
      "QRIS dan VA aktif cukup dengan API key AutoLaris; rekonsiliasi otomatis",
      "Data pembeli milik Anda, terpisah per toko, dan bisa diekspor",
    ],
    shot: SHOTS.payments,
  },
  {
    id: "mulai",
    label: "Setup gratis",
    title: "Siapkan toko gratis tanpa batas waktu persiapan",
    summary: "Atur katalog dan review tampilan di HP sepuasnya sebelum membayar; saat sudah berlangganan, tersedia masa tenggang 48 jam setelah jatuh tempo agar campaign tidak terhenti mendadak.",
    points: [
      "Toko aktif di nama-toko.adsbook.my.id sejak mendaftar, tanpa biaya awal",
      "Mode Review Pemilik: Anda mengecek tampilan asli toko di HP seperti pembeli, sementara pengunjung melihat toko sedang disiapkan",
      "Checklist menunjukkan langkah yang tersisa",
      "Setelah berlangganan: masa tenggang 48 jam setelah jatuh tempo agar iklan aktif tidak terhenti mendadak",
    ],
    shot: SHOTS.setup,
  },
  {
    id: "infra",
    label: "Database terpisah",
    title: "Database 10 GB khusus untuk setiap toko",
    summary: "Setiap toko punya database sendiri, jadi lonjakan trafik di toko lain tidak membebani data toko Anda.",
    points: [
      "Dilayani dari jaringan edge global, dengan database sendiri untuk setiap toko di Asia-Pasifik",
      "Backup harian dan SSL otomatis, termasuk untuk domain sendiri",
    ],
    specs: [
      { value: "348", label: "kota jaringan edge, di 100+ negara" },
      { value: "50 ms", label: "dari 95% pengguna internet dunia" },
      { value: "10 GB", label: "database sendiri per toko" },
      { value: "1.000/dtk", label: "permintaan per toko" },
    ],
  },
];

/** Everything else a store runs on, one line each (/fitur and the home). */
export const CAPABILITIES: Array<{ title: string; text: string }> = [
  { title: "Domain sendiri", text: "Satu record CNAME, SSL otomatis, dan bisa diganti kapan saja." },
  { title: "Landing page", text: "Dibuat dari admin, dengan form order di dalamnya." },
  { title: "Katalog dan feed", text: "Varian dan foto; feed Google Merchant dan katalog Meta terisi otomatis." },
  { title: "Analitik per platform", text: "Revenue dan pesanan per platform iklan, campaign, produk, landing page, lokasi, dan jam beli." },
  { title: "Link UTM", text: "Link iklan ber-UTM untuk Facebook, Instagram, Google, TikTok, atau WhatsApp." },
  { title: "Tim dengan peran", text: "Owner, admin, advertiser, dan CS hanya melihat menu tugasnya." },
  { title: "Draf konten AI", text: "Draf deskripsi produk dengan AI; Anda yang menerbitkan." },
  { title: "Template CRM", text: "Pesan WhatsApp dengan nama, produk, dan data pesanan terisi." },
  { title: "API dan CLI", text: "REST API untuk frontend sendiri, Operations API dan CLI untuk skrip." },
];

/** FAQ grouped by the question a seller brings (/faq), drawn from the two lists above. */
export const FAQ_GROUPS: Array<{ title: string; items: Faq[] }> = [
  { title: "Biaya, komisi, dan langganan", items: [FAQ_SHORT[2], FAQ_SHORT[3], FAQ_MORE[2], FAQ_MORE[3], FAQ_MORE[9]] },
  { title: "Hybrid Form, iklan, dan tracking 1:1", items: [FAQ_SHORT[0], FAQ_SHORT[1], FAQ_MORE[0], FAQ_MORE[7], FAQ_MORE[8]] },
  { title: "Dana, data, dan domain", items: [FAQ_SHORT[4], FAQ_MORE[4], FAQ_MORE[10]] },
  { title: "Memulai", items: [FAQ_MORE[1], FAQ_MORE[5], FAQ_MORE[6]] },
];
