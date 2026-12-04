// Lumbre API: puente mínimo entre la app web de Lumbre y la API de Anthropic.
// Sin dependencias (Node 18+). La clave vive solo en la variable de entorno ANTHROPIC_API_KEY.
"use strict";
const http = require("http");

const VERSION = "12";
const ARRANQUE = new Date();
// Diagnóstico: últimos fallos (sin contenido de las conversaciones) para poder ver la causa sin entrar a los logs.
const fallos = []; let consultasOk = 0, consultasMal = 0, ultimaPrueba = 0;
function anotar(motivo){ fallos.push({hora: new Date().toISOString(), motivo: String(motivo).slice(0, 260)}); if(fallos.length > 15) fallos.shift(); }
const PUERTO = process.env.PORT || 3000;
const CLAVE = process.env.ANTHROPIC_API_KEY || "";
const MODELO = process.env.LUMBRE_MODELO || "claude-haiku-5-5";
const MODELO_RAPIDO = process.env.LUMBRE_MODELO_RAPIDO || MODELO;
const ORIGENES = (process.env.LUMBRE_ORIGENES || "https://konnexys.com,https://www.konnexys.com").split(",").map(s => s.trim()).filter(Boolean);
const DESTINO = process.env.LUMBRE_DESTINO || "https://api.anthropic.com/v1/messages";
const TOPE_DIARIO = +(process.env.LUMBRE_TOPE_DIARIO || 1500);   // consultas totales por día
const TOPE_IP_10MIN = +(process.env.LUMBRE_TOPE_IP_10MIN || 20); // por persona cada 10 minutos
const TOPE_IP_DIA = +(process.env.LUMBRE_TOPE_IP_DIA || 120);    // por persona por día
const MAX_MENSAJES = 24, MAX_CARACTERES = 30000;
// Claude Haiku 5.5 "piensa" antes de escribir, y ese pensamiento cuenta dentro de max_tokens: con un tope bajo la
// respuesta salía cortada o vacía. Para respuestas cortas de conversación se apaga el pensamiento; si el modelo
// configurado no lo permite (responde 400), se vuelve a pedir con pensamiento y un tope amplio.
let pensamientoApagado = process.env.LUMBRE_PENSAR !== "1";
function pedidoPara(mens, rapido){
  const p = {model: rapido ? MODELO_RAPIDO : MODELO, system: SISTEMA, messages: mens, stream: true, max_tokens: pensamientoApagado ? 1500 : 8000};
  if(pensamientoApagado) p.thinking = {type: "disabled"};
  return JSON.stringify(p);
}
const CONTINUA = "Tu mensaje anterior se cortó a la mitad. Continúa exactamente desde donde quedó: no repitas nada de lo ya escrito, no saludes y no comentes el corte. Empieza por las letras o la palabra que faltaban.";

const SISTEMA = "Formas parte de Lumbre, una app cristiana de lectura bíblica, reflexión, oración y consejería. " +
  "Sigue las instrucciones de formato y de trato que vienen en la conversación, siempre dentro de ese propósito: la Biblia, la vida de fe, la familia, el matrimonio y las relaciones. " +
  "Si te piden algo ajeno a eso (programar, tareas, noticias, contenido para otros fines), declina con amabilidad en una frase y ofrece volver al tema. " +
  "Eres una IA y lo dices con sencillez si te lo preguntan. No sustituyes a un pastor, médico ni terapeuta. " +
  "Si la persona expresa peligro, violencia en casa o desesperación, responde con cuidado y anímala a buscar ayuda de alguien de confianza y de los servicios de emergencia de su localidad.";

// ---- límites en memoria (se reinician con el servicio) ----
const porIp = new Map(); let dia = "", totalDia = 0;
function permitir(ip){
  const ahora = Date.now(), hoy = new Date().toISOString().slice(0, 10);
  if(hoy !== dia){ dia = hoy; totalDia = 0; porIp.clear(); }
  if(totalDia >= TOPE_DIARIO) return false;
  const r = porIp.get(ip) || {recientes: [], dia: 0};
  r.recientes = r.recientes.filter(t => ahora - t < 600000);
  if(r.recientes.length >= TOPE_IP_10MIN || r.dia >= TOPE_IP_DIA){ porIp.set(ip, r); return false; }
  r.recientes.push(ahora); r.dia++; totalDia++; porIp.set(ip, r);
  if(porIp.size > 20000) porIp.clear();
  return true;
}
function validar(cuerpo){
  const m = cuerpo && cuerpo.mensajes;
  if(!Array.isArray(m) || !m.length || m.length > MAX_MENSAJES) return null;
  let total = 0; const limpio = [];
  for(let i = 0; i < m.length; i++){
    const x = m[i]; if(!x || typeof x.content !== "string" || !x.content.trim()) return null;
    const rol = i % 2 === 0 ? "user" : "assistant"; if(x.role !== rol) return null;
    total += x.content.length; limpio.push({role: rol, content: x.content});
  }
  if(limpio[limpio.length - 1].role !== "user" || total > MAX_CARACTERES) return null;
  return limpio;
}
function cabecerasCors(origen){
  const h = {"Vary": "Origin"};
  if(origen && ORIGENES.includes(origen)){ h["Access-Control-Allow-Origin"] = origen; h["Access-Control-Allow-Methods"] = "GET, POST, OPTIONS"; h["Access-Control-Allow-Headers"] = "content-type"; h["Access-Control-Max-Age"] = "86400"; }
  return h;
}
function leerJson(req, max){
  return new Promise((ok, mal) => { let t = "", n = 0;
    req.on("data", c => { n += c.length; if(n > max){ mal(new Error("grande")); req.destroy(); } else t += c; });
    req.on("end", () => { try{ ok(JSON.parse(t || "{}")); }catch(e){ mal(e); } }); req.on("error", mal); });
}

// ---- YouVersion Platform: versiones de la Biblia con licencia, solo en línea ----
const CLAVE_YV = process.env.YOUVERSION_APP_KEY || "";
const YV = "https://api.youversion.com/v1";
// Versiones que ofrece Lumbre, en este orden (ids de YouVersion): NVI 2025, LBLA, NBLA, Palabra de Dios para ti, Versión Biblia Libre.
// Se cambian con la variable LUMBRE_BIBLIAS sin tocar el código.
const BIBLIAS_PERMITIDAS = (process.env.LUMBRE_BIBLIAS || "128,89,103,3365,3291").split(",").map(s => s.trim()).filter(Boolean);
// Nombres a mostrar cuando la ficha de YouVersion trae una sigla poco clara o una errata.
const NOMBRES_BIBLIA = {"3365": ["PDT", "Palabra de Dios para ti"]};
let biblias = null, bibliasHora = 0; const usoYV = new Map();
function permitirYV(ip){ const ahora = Date.now(), u = usoYV.get(ip) || []; const rec = u.filter(t => ahora - t < 600000); if(rec.length >= 120) return false; rec.push(ahora); usoYV.set(ip, rec); if(usoYV.size > 5000) usoYV.clear(); return true; }
async function pedirYV(camino){
  const r = await fetch(YV + camino, {headers: {"X-YVP-App-Key": CLAVE_YV, "accept": "application/json"}});
  const t = await r.text(); let j = null; try{ j = JSON.parse(t); }catch(_){}
  return {estado: r.status, json: j, texto: t};
}
async function listarBiblias(){
  if(biblias && Date.now() - bibliasHora < 3600000) return biblias;
  const crudas = []; let ficha = "";
  for(let i = 0; i < 6; i++){
    const r = await pedirYV("/bibles?language_ranges[]=es&page_size=99" + (ficha ? "&page_token=" + encodeURIComponent(ficha) : ""));
    if(r.estado !== 200 || !r.json) throw new Error("YouVersion " + r.estado + ": " + r.texto.slice(0, 200));
    crudas.push(...(r.json.data || [])); ficha = r.json.next_page_token || ""; if(!ficha) break;
  }
  // La atribución es obligatoria: sale de la ficha de cada versión (copyright y, si falta, promotional_content). Sin atribución, la versión no se ofrece.
  const elegidas = crudas.filter(b => BIBLIAS_PERMITIDAS.includes(String(b.id))).sort((a, b) => BIBLIAS_PERMITIDAS.indexOf(String(a.id)) - BIBLIAS_PERMITIDAS.indexOf(String(b.id)));
  const lista = (await Promise.all(elegidas.map(async b => {
    let d = b; try{ const r = await pedirYV("/bibles/" + b.id); if(r.estado === 200 && r.json) d = r.json; }catch(_){}
    const atribucion = sinEtiquetas(d.copyright) || sinEtiquetas(d.promotional_content);
    if(!atribucion) return null;
    const nombre = NOMBRES_BIBLIA[String(b.id)] || [];
    return {id: String(b.id), sigla: nombre[0] || d.localized_abbreviation || d.abbreviation || "", titulo: nombre[1] || d.localized_title || d.title || "", editorial: d.publisher_name || "", atribucion: atribucion.slice(0, 900), libros: d.books || b.books || [], enlace: d.youversion_deep_link || ""};
  }))).filter(Boolean);
  biblias = lista; bibliasHora = Date.now(); return lista;
}
function sinEtiquetas(t){ return String(t || "").replace(/<[^>]*>/g, " ").replace(/&nbsp;/g, " ").replace(/&amp;/g, "&").replace(/\s+/g, " ").trim(); }

const servidor = http.createServer(async (req, res) => {
  const origen = req.headers.origin || "", cors = cabecerasCors(origen);
  const fin = (codigo, texto) => { res.writeHead(codigo, Object.assign({"content-type": "text/plain; charset=utf-8"}, cors)); res.end(texto); };
  const ruta = (req.url || "").split("?")[0];
  if(req.method === "GET" && (ruta === "/" || ruta === "/salud")) return fin(200, "Lumbre API en línea · versión " + VERSION + " · modelo " + MODELO);
  if(req.method === "GET" && ruta === "/diagnostico"){
    const info = {version: VERSION, modelo: MODELO, pensamiento_apagado: pensamientoApagado, clave_configurada: !!CLAVE, arranque: ARRANQUE.toISOString(), activo_segundos: Math.round((Date.now() - ARRANQUE) / 1000), consultas_ok: consultasOk, consultas_fallidas: consultasMal, consultas_hoy: totalDia, ultimos_fallos: fallos};
    if(/[?&]probar=1/.test(req.url || "") && CLAVE && Date.now() - ultimaPrueba > 60000){   // una llamada mínima real, como máximo una por minuto
      ultimaPrueba = Date.now();
      try{
        const r = await fetch(DESTINO, {method: "POST", headers: {"content-type": "application/json", "x-api-key": CLAVE, "anthropic-version": "2023-06-01"}, body: JSON.stringify({model: MODELO, max_tokens: 8, messages: [{role: "user", content: "Di hola."}]})});
        const cuerpoPrueba = await r.text().catch(() => "");
        info.prueba = {estado: r.status, detalle: r.ok ? "correcto" : cuerpoPrueba.slice(0, 300), limites: {pedidos_restantes: r.headers.get("anthropic-ratelimit-requests-remaining"), tokens_salida_restantes: r.headers.get("anthropic-ratelimit-output-tokens-remaining"), tokens_entrada_restantes: r.headers.get("anthropic-ratelimit-input-tokens-remaining"), reintentar_en: r.headers.get("retry-after")}};
      }catch(e){ info.prueba = {estado: 0, detalle: "red: " + (e && e.message)}; }
    }
    if(/[?&]probar=2/.test(req.url || "") && CLAVE && Date.now() - ultimaPrueba > 60000){   // prueba de una respuesta larga en streaming, igual que una consulta real
      ultimaPrueba = Date.now(); const t0 = Date.now(), p = {estado: 0, ms_primera_palabra: null, ms_total: null, caracteres: 0, trozos: 0, termino_bien: false, motivo_fin: null, error: null};
      try{
        const r = await fetch(DESTINO, {method: "POST", headers: {"content-type": "application/json", "x-api-key": CLAVE, "anthropic-version": "2023-06-01"}, body: pedidoPara([{role: "user", content: "Escribe una guía de estudio bíblico de unas 220 palabras sobre la ansiedad, con tres versículos."}], false)});
        p.estado = r.status;
        if(!r.ok) p.error = (await r.text().catch(() => "")).slice(0, 300);
        else { const dec = new TextDecoder(); let resto = "";
          for await (const trozo of r.body){ p.trozos++; resto += dec.decode(trozo, {stream: true}); const lineas = resto.split("\n"); resto = lineas.pop();
            for(const l of lineas){ if(!l.startsWith("data:")) continue; let ev; try{ ev = JSON.parse(l.slice(5)); }catch(_){ continue; }
              if(ev.type === "content_block_delta" && ev.delta && typeof ev.delta.text === "string"){ if(p.ms_primera_palabra === null) p.ms_primera_palabra = Date.now() - t0; p.caracteres += ev.delta.text.length; }
              else if(ev.type === "message_delta" && ev.delta) p.motivo_fin = ev.delta.stop_reason || p.motivo_fin;
              else if(ev.type === "message_stop") p.termino_bien = true;
              else if(ev.type === "error") p.error = JSON.stringify(ev.error || ev).slice(0, 300); } } }
      }catch(e){ p.error = "corte: " + (e && e.message) + (e && e.cause ? " | " + (e.cause.code || e.cause.message) : ""); }
      p.ms_total = Date.now() - t0; info.prueba_larga = p;
    }
    info.youversion_configurada = !!CLAVE_YV;
    if(/[?&]probar=3/.test(req.url || "") && CLAVE_YV && Date.now() - ultimaPrueba > 60000){   // qué versiones en español deja usar la clave y cómo llega un pasaje
      ultimaPrueba = Date.now(); const y = {};
      try{ const b = await pedirYV("/bibles?language_ranges[]=es&page_size=99"); y.estado_lista = b.estado; y.cantidad = b.json && b.json.data ? b.json.data.length : 0; y.hay_mas = !!(b.json && b.json.next_page_token);
        y.muestra_cruda = b.json && b.json.data && b.json.data[0] ? b.json.data[0] : b.texto.slice(0, 400);
        y.versiones = (b.json && b.json.data || []).map(v => [v.id, v.abbreviation || v.local_abbreviation, v.local_title || v.title].join(" | "));
        const primera = b.json && b.json.data && b.json.data[0];
        if(primera){ const p = await pedirYV("/bibles/" + primera.id + "/passages/JHN.3.16"); y.estado_pasaje = p.estado; y.pasaje_crudo = p.texto.slice(0, 700); }
      }catch(e){ y.error = String(e && e.message); }
      info.youversion = y;
    }
    if(/[?&]probar=4/.test(req.url || "") && CLAVE_YV && Date.now() - ultimaPrueba > 60000){   // cómo llega el HTML de un capítulo y la atribución de cada versión
      ultimaPrueba = Date.now(); const y = {};
      try{ const l = await listarBiblias(); y.versiones = l.map(v => ({id: v.id, sigla: v.sigla, titulo: v.titulo, atribucion: v.atribucion.slice(0, 160), libros: v.libros.length}));
        const id = (l.find(v => /NVI/.test(v.sigla)) || l[0] || {}).id; const p = await pedirYV("/bibles/" + id + "/passages/PSA.117?format=html"); y.biblia = id; y.estado = p.estado; y.html_salmo_117 = p.json ? String(p.json.content).slice(0, 2600) : p.texto.slice(0, 600); y.campos = p.json ? Object.keys(p.json) : [];
        const q = await pedirYV("/bibles/" + id + "/passages/JHN.3.16-17?format=html"); y.html_rango = q.json ? String(q.json.content).slice(0, 1200) : q.texto.slice(0, 300);
      }catch(e){ y.error = String(e && e.message); }
      info.youversion_html = y;
    }
    res.writeHead(200, {"content-type": "application/json; charset=utf-8", "cache-control": "no-store"}); return res.end(JSON.stringify(info, null, 1));
  }
  if(ruta === "/v1/biblias" || ruta === "/v1/pasaje"){
    if(req.method === "OPTIONS"){ res.writeHead(204, cors); return res.end(); }
    if(req.method !== "GET") return fin(405, "Método no permitido");
    if(!ORIGENES.includes(origen)) return fin(403, "Origen no permitido");
    if(!CLAVE_YV) return fin(503, "YouVersion sin configurar");
    const ip = String(req.headers["x-forwarded-for"] || req.socket.remoteAddress || "").split(",")[0].trim();
    if(!permitirYV(ip)) return fin(429, "Demasiadas lecturas seguidas");
    const json = (codigo, o) => { res.writeHead(codigo, Object.assign({"content-type": "application/json; charset=utf-8", "cache-control": "no-store"}, cors)); res.end(JSON.stringify(o)); };
    try{
      if(ruta === "/v1/biblias") return json(200, {biblias: await listarBiblias()});
      const q = new URL(req.url, "http://x").searchParams, id = q.get("biblia") || "", ref = q.get("ref") || "";
      if(!/^\d{1,6}$/.test(id) || !/^[A-Z0-9]{3}\.\d{1,3}(\.\d{1,3}(-\d{1,3})?)?$/.test(ref)) return fin(400, "Referencia no válida");
      const v = (await listarBiblias()).find(x => x.id === id);
      if(!v) return fin(404, "Versión no disponible");
      const r = await pedirYV("/bibles/" + id + "/passages/" + ref + "?format=html");
      if(r.estado !== 200 || !r.json){ anotar("youversion " + r.estado + " " + ref); return fin(r.estado === 404 ? 404 : 502, "No se pudo leer el pasaje"); }
      return json(200, {html: String(r.json.content || ""), referencia: r.json.reference || "", sigla: v.sigla, titulo: v.titulo, atribucion: v.atribucion, enlace: v.enlace});
    }catch(e){ anotar("youversion: " + (e && e.message)); return fin(502, "No se pudo consultar YouVersion"); }
  }
  if(ruta !== "/v1/consultar") return fin(404, "No encontrado");
  if(req.method === "OPTIONS"){ res.writeHead(204, cors); return res.end(); }
  if(req.method !== "POST") return fin(405, "Método no permitido");
  if(!ORIGENES.includes(origen)) return fin(403, "Origen no permitido");
  if(!CLAVE) return fin(503, "Servicio sin configurar");
  const ip = String(req.headers["x-forwarded-for"] || req.socket.remoteAddress || "").split(",")[0].trim();
  let cuerpo; try{ cuerpo = await leerJson(req, 200000); }catch(_){ return fin(400, "Solicitud no válida"); }
  const mensajes = validar(cuerpo); if(!mensajes){ console.error("Lumbre: solicitud no válida |", Array.isArray(cuerpo && cuerpo.mensajes) ? cuerpo.mensajes.map(m => (m && m.role) + ":" + (m && typeof m.content === "string" ? m.content.length : "?")).join(",") : "sin mensajes"); return fin(400, "Solicitud no válida"); }
  if(!permitir(ip)) return fin(429, "Demasiadas consultas");

  const control = new AbortController(); res.on("close", () => { if(!res.writableEnded) control.abort(); });
  let texto = "", completo = false, motivo = "", intentos = 0;
  const escribir = t => { if(!res.headersSent) res.writeHead(200, Object.assign({"content-type": "text/plain; charset=utf-8", "cache-control": "no-store", "x-accel-buffering": "no", "x-lumbre": "2", "Access-Control-Expose-Headers": "x-lumbre"}, cors)); res.write(t); };
  // Hasta tres llamadas. Si Anthropic falla antes de escribir, se reintenta; si corta a media respuesta,
  // se le pide continuar desde lo ya escrito, para que la persona nunca reciba un mensaje a medias.
  while(!completo && intentos < 4 && !control.signal.aborted){
    if(intentos++ > 0) await new Promise(r => setTimeout(r, 700));
    const previo = texto.replace(/\s+$/, "");
    const mens = previo ? mensajes.concat([{role: "assistant", content: previo}, {role: "user", content: CONTINUA}]) : mensajes;
    let arriba;
    try{
      arriba = await fetch(DESTINO, {method: "POST", signal: control.signal, headers: {"content-type": "application/json", "x-api-key": CLAVE, "anthropic-version": "2023-06-01"}, body: pedidoPara(mens, cuerpo.rapido)});
    }catch(e){ motivo = "red: " + (e && e.message); if(!control.signal.aborted) anotar(motivo); continue; }
    if(!arriba.ok || !arriba.body){
      motivo = "estado " + arriba.status + ": " + (await arriba.text().catch(() => "")).slice(0, 300);
      console.error("Lumbre: Anthropic respondió", motivo); anotar(motivo);
      if(arriba.status === 400 && pensamientoApagado && /thinking/i.test(motivo)){ pensamientoApagado = false; anotar("este modelo no permite apagar el pensamiento; se usa con tope amplio"); continue; }
      if(arriba.status === 429 || arriba.status >= 500) continue;   // saturación o fallo temporal: reintenta
      break;                                                        // clave, modelo o solicitud inválidos: no sirve reintentar
    }
    const dec = new TextDecoder(); let resto = "", fin_ok = false;
    try{
      for await (const trozo of arriba.body){
        resto += dec.decode(trozo, {stream: true}); const lineas = resto.split("\n"); resto = lineas.pop();
        for(const l of lineas){ if(!l.startsWith("data:")) continue;
          let ev; try{ ev = JSON.parse(l.slice(5)); }catch(_){ continue; }
          if(ev.type === "content_block_delta" && ev.delta && typeof ev.delta.text === "string" && ev.delta.text){ texto += ev.delta.text; escribir(ev.delta.text); }
          else if(ev.type === "message_stop") fin_ok = true;
          else if(ev.type === "error"){ motivo = "evento de error: " + JSON.stringify(ev.error || ev).slice(0, 300); console.error("Lumbre:", motivo); anotar(motivo); }
          else if(ev.type === "message_delta" && ev.delta && ev.delta.stop_reason && ev.delta.stop_reason !== "end_turn"){ anotar("fin con motivo " + ev.delta.stop_reason); }
        }
      }
    }catch(e){ motivo = "corte de la respuesta: " + (e && e.message) + (e && e.cause ? " | " + (e.cause.code || e.cause.message) : ""); if(!control.signal.aborted){ console.error("Lumbre:", motivo); anotar(motivo); } }
    if(fin_ok && texto) completo = true;
    else if(!motivo) motivo = texto ? "respuesta interrumpida" : "respuesta vacía";
    if(!completo && texto) console.error("Lumbre: respuesta a medias (" + texto.length + " caracteres), se pide continuar |", motivo);
  }
  if(res.headersSent){ if(completo){ consultasOk++; res.write("\u001e"); } else { consultasMal++; anotar("entregada incompleta: " + motivo); } return res.end(); }   // \u001e = marca de respuesta completa
  if(control.signal.aborted) return;
  consultasMal++; anotar("sin respuesta: " + motivo); console.error("Lumbre: consulta sin respuesta |", motivo);
  return fin(/estado 429/.test(motivo) ? 429 : 502, "No se pudo consultar");
});
// Al redesplegar, Render avisa con SIGTERM: se dejan terminar las respuestas en curso antes de salir.
process.on("uncaughtException", e => { console.error("Lumbre: excepción no controlada |", e && e.stack || e); anotar("excepción: " + (e && e.message)); });
process.on("unhandledRejection", e => { console.error("Lumbre: promesa rechazada |", e && e.stack || e); anotar("promesa rechazada: " + (e && e.message)); });
process.on("SIGTERM", () => { console.log("Lumbre API: cerrando tras terminar las respuestas en curso"); servidor.close(() => process.exit(0)); setTimeout(() => process.exit(0), 25000).unref(); });
servidor.listen(PUERTO, () => console.log("Lumbre API escuchando en", PUERTO, "| modelo:", MODELO, "| orígenes:", ORIGENES.join(", ")));
