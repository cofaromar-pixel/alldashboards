// Función serverless de Vercel: GET /api/titulares
// Junta titulares de alertas ANMAT y de diarios (RSS) y los devuelve en JSON.
// Vercel la guarda en caché 15 minutos para que el tablero abra rápido.

const UA = "Mozilla/5.0 (compatible; alldashboards-titulares/1.0)";
const TIMEOUT_MS = 7000;
const POR_FUENTE = 8; // máximo de titulares por diario

const FUENTES = [
  // Nacionales
  { id: "clarin",    nombre: "Clarín",     cat: "nac", tipo: "rss", url: "https://www.clarin.com/rss/lo-ultimo/" },
  { id: "lanacion",  nombre: "La Nación",  cat: "nac", tipo: "rss", url: "https://www.lanacion.com.ar/arc/outboundfeeds/rss/?outputType=xml" },
  { id: "infobae",   nombre: "Infobae",    cat: "nac", tipo: "rss", url: "https://www.infobae.com/arc/outboundfeeds/rss/" },
  { id: "pagina12",  nombre: "Página/12",  cat: "nac", tipo: "rss", url: "https://www.pagina12.com.ar/arc/outboundfeeds/rss/portada/" },
  { id: "perfil",    nombre: "Perfil",     cat: "nac", tipo: "rss", url: "https://www.perfil.com/feed" },
  { id: "ambito",    nombre: "Ámbito",     cat: "nac", tipo: "rss", url: "https://www.ambito.com/rss/pages/home.xml" },
  { id: "eldiarioar",nombre: "elDiarioAR", cat: "nac", tipo: "rss", url: "https://www.eldiarioar.com/rss/" },
  // Internacionales
  { id: "elpais",    nombre: "El País",    cat: "int", tipo: "rss", url: "https://feeds.elpais.com/mrss-s/pages/ep/site/elpais.com/portada" },
  { id: "bbc",       nombre: "BBC Mundo",  cat: "int", tipo: "rss", url: "https://feeds.bbci.co.uk/mundo/rss.xml" },
  { id: "dw",        nombre: "DW",         cat: "int", tipo: "rss", url: "https://rss.dw.com/xml/rss-sp-all" },
  { id: "france24",  nombre: "France 24",  cat: "int", tipo: "rss", url: "https://www.france24.com/es/rss" },
  { id: "rt",        nombre: "RT",         cat: "int", tipo: "rss", url: "https://actualidad.rt.com/feeds/all.rss" },
  // Alternativos
  { id: "rebelion",  nombre: "Rebelión",   cat: "alt", tipo: "wp",  url: "https://rebelion.org/wp-json/wp/v2/posts?per_page=10&_fields=title,link,date_gmt" },
  { id: "telesur",   nombre: "teleSUR",    cat: "alt", tipo: "rss", url: "https://www.telesurtv.net/feed/" },
];

const ANMAT_URL = "https://www.argentina.gob.ar/anmat/alertas";

const MESES = { enero:0, febrero:1, marzo:2, abril:3, mayo:4, junio:5, julio:6, agosto:7, septiembre:8, setiembre:8, octubre:9, noviembre:10, diciembre:11 };

async function traer(url) {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), TIMEOUT_MS);
  try {
    const r = await fetch(url, { headers: { "User-Agent": UA, "Accept": "*/*" }, signal: ctrl.signal, redirect: "follow" });
    if (!r.ok) throw new Error("HTTP " + r.status);
    const buf = await r.arrayBuffer();
    // respetar el juego de caracteres declarado (algunos feeds usan ISO-8859-1)
    const ct = (r.headers.get("content-type") || "").toLowerCase();
    let cs = (ct.match(/charset=([\w-]+)/) || [])[1];
    if (!cs) {
      const head = new TextDecoder("latin1").decode(buf.slice(0, 200));
      cs = (head.match(/encoding=["']([\w-]+)["']/i) || [])[1];
    }
    try { return new TextDecoder(cs || "utf-8").decode(buf); }
    catch { return new TextDecoder("utf-8").decode(buf); }
  } finally {
    clearTimeout(t);
  }
}

function decodificar(s) {
  if (!s) return "";
  return s
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, "$1")
    .replace(/<[^>]+>/g, " ")
    .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(+n))
    .replace(/&#x([0-9a-f]+);/gi, (_, n) => String.fromCodePoint(parseInt(n, 16)))
    .replace(/&quot;/g, '"').replace(/&apos;|&#039;/g, "'")
    .replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/\s+/g, " ")
    .trim();
}

function etiqueta(bloque, nombre) {
  const m = bloque.match(new RegExp("<" + nombre + "(?:\\s[^>]*)?>([\\s\\S]*?)</" + nombre + ">", "i"));
  return m ? m[1] : "";
}

function parsearRSS(xml, f) {
  const items = xml.match(/<item[\s>][\s\S]*?<\/item>/gi) || xml.match(/<entry[\s>][\s\S]*?<\/entry>/gi) || [];
  return items.map(it => {
    const titulo = decodificar(etiqueta(it, "title"));
    let link = decodificar(etiqueta(it, "link"));
    if (!link) { const m = it.match(/<link[^>]+href=["']([^"']+)["']/i); if (m) link = m[1]; }
    if (!link) link = decodificar(etiqueta(it, "guid"));
    const fecha = decodificar(etiqueta(it, "pubDate") || etiqueta(it, "dc:date") || etiqueta(it, "published") || etiqueta(it, "updated"));
    const ts = Date.parse(fecha);
    return { t: titulo, u: link, d: isNaN(ts) ? null : new Date(ts).toISOString(), f: f.nombre, c: f.cat };
  }).filter(x => x.t && /^https?:\/\//.test(x.u));
}

function parsearWP(txt, f) {
  return JSON.parse(txt).map(p => ({
    t: decodificar(p.title && p.title.rendered),
    u: p.link,
    d: p.date_gmt ? new Date(p.date_gmt + "Z").toISOString() : null,
    f: f.nombre,
    c: f.cat,
  })).filter(x => x.t && x.u);
}

function parsearANMAT(html) {
  const out = [];
  const vistos = new Set();
  const re = /<a[^>]+href="(\/noticias\/[^"#?]+)"[^>]*>([\s\S]{0,600}?)<\/a>/gi;
  let m;
  while ((m = re.exec(html))) {
    const texto = decodificar(m[2]);
    const fm = texto.match(/^(\d{1,2}) de ([a-zé]+) de (\d{4})\s*(.*)$/i);
    if (!fm || vistos.has(m[1])) continue;
    vistos.add(m[1]);
    const mes = MESES[fm[2].toLowerCase()];
    const d = mes === undefined ? null : new Date(Date.UTC(+fm[3], mes, +fm[1], 15)).toISOString();
    out.push({ t: fm[4].trim(), u: "https://www.argentina.gob.ar" + m[1], d, f: "ANMAT", c: "anmat" });
  }
  return out;
}

async function cargarFuente(f) {
  const txt = await traer(f.url);
  const lista = f.tipo === "wp" ? parsearWP(txt, f) : parsearRSS(txt, f);
  lista.sort((a, b) => (b.d || "").localeCompare(a.d || ""));
  return lista.slice(0, POR_FUENTE);
}

export default async function handler(req, res) {
  const [anmatR, ...resto] = await Promise.allSettled([
    traer(ANMAT_URL).then(parsearANMAT),
    ...FUENTES.map(cargarFuente),
  ]);

  const anmat = anmatR.status === "fulfilled" ? anmatR.value.slice(0, 8) : [];
  const titulares = [];
  const estado = { ANMAT: anmatR.status === "fulfilled" ? anmat.length : "error" };
  resto.forEach((r, i) => {
    const f = FUENTES[i];
    if (r.status === "fulfilled") { titulares.push(...r.value); estado[f.nombre] = r.value.length; }
    else estado[f.nombre] = "error";
  });
  titulares.sort((a, b) => (b.d || "").localeCompare(a.d || ""));

  res.setHeader("Content-Type", "application/json; charset=utf-8");
  res.setHeader("Cache-Control", "public, s-maxage=900, stale-while-revalidate=1800");
  res.status(200).send(JSON.stringify({ actualizado: new Date().toISOString(), anmat, titulares, estado }));
}
