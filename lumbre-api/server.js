// Lumbre API: puente mínimo entre la app web de Lumbre y la API de Anthropic.
// Sin dependencias (Node 18+). La clave vive solo en la variable de entorno ANTHROPIC_API_KEY.
"use strict";
const http = require("http");

const PUERTO = process.env.PORT || 3000;
const CLAVE = process.env.ANTHROPIC_API_KEY || "";
const MODELO = process.env.LUMBRE_MODELO || "claude-haiku-5-5";
const MODELO_RAPIDO = process.env.LUMBRE_MODELO_RAPIDO || MODELO;
const ORIGENES = (process.env.LUMBRE_ORIGENES || "https://konnexys.com,https://www.konnexys.com").split(",").map(s => s.trim()).filter(Boolean);
const DESTINO = process.env.LUMBRE_DESTINO || "https://api.anthropic.com/v1/messages";
const TOPE_DIARIO = +(process.env.LUMBRE_TOPE_DIARIO || 1500);   // consultas totales por día
const TOPE_IP_10MIN = +(process.env.LUMBRE_TOPE_IP_10MIN || 20); // por persona cada 10 minutos
const TOPE_IP_DIA = +(process.env.LUMBRE_TOPE_IP_DIA || 120);    // por persona por día
const MAX_MENSAJES = 24, MAX_CARACTERES = 30000, MAX_TOKENS = 900;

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
  if(origen && ORIGENES.includes(origen)){ h["Access-Control-Allow-Origin"] = origen; h["Access-Control-Allow-Methods"] = "POST, OPTIONS"; h["Access-Control-Allow-Headers"] = "content-type"; h["Access-Control-Max-Age"] = "86400"; }
  return h;
}
function leerJson(req, max){
  return new Promise((ok, mal) => { let t = "", n = 0;
    req.on("data", c => { n += c.length; if(n > max){ mal(new Error("grande")); req.destroy(); } else t += c; });
    req.on("end", () => { try{ ok(JSON.parse(t || "{}")); }catch(e){ mal(e); } }); req.on("error", mal); });
}

const servidor = http.createServer(async (req, res) => {
  const origen = req.headers.origin || "", cors = cabecerasCors(origen);
  const fin = (codigo, texto) => { res.writeHead(codigo, Object.assign({"content-type": "text/plain; charset=utf-8"}, cors)); res.end(texto); };
  const ruta = (req.url || "").split("?")[0];
  if(req.method === "GET" && (ruta === "/" || ruta === "/salud")) return fin(200, "Lumbre API en línea");
  if(ruta !== "/v1/consultar") return fin(404, "No encontrado");
  if(req.method === "OPTIONS"){ res.writeHead(204, cors); return res.end(); }
  if(req.method !== "POST") return fin(405, "Método no permitido");
  if(!ORIGENES.includes(origen)) return fin(403, "Origen no permitido");
  if(!CLAVE) return fin(503, "Servicio sin configurar");
  const ip = String(req.headers["x-forwarded-for"] || req.socket.remoteAddress || "").split(",")[0].trim();
  let cuerpo; try{ cuerpo = await leerJson(req, 200000); }catch(_){ return fin(400, "Solicitud no válida"); }
  const mensajes = validar(cuerpo); if(!mensajes) return fin(400, "Solicitud no válida");
  if(!permitir(ip)) return fin(429, "Demasiadas consultas");

  const control = new AbortController(); res.on("close", () => control.abort());
  let arriba;
  try{
    arriba = await fetch(DESTINO, {method: "POST", signal: control.signal,
      headers: {"content-type": "application/json", "x-api-key": CLAVE, "anthropic-version": "2023-06-01"},
      body: JSON.stringify({model: cuerpo.rapido ? MODELO_RAPIDO : MODELO, max_tokens: MAX_TOKENS, system: SISTEMA, messages: mensajes, stream: true})});
  }catch(e){ return fin(502, "No se pudo consultar"); }
  if(!arriba.ok || !arriba.body){ console.error("Anthropic respondió", arriba.status, (await arriba.text().catch(() => "")).slice(0, 300)); return fin(arriba.status === 429 ? 429 : 502, "No se pudo consultar"); }

  res.writeHead(200, Object.assign({"content-type": "text/plain; charset=utf-8", "cache-control": "no-store", "x-accel-buffering": "no"}, cors));
  const dec = new TextDecoder(); let resto = "";
  try{
    for await (const trozo of arriba.body){
      resto += dec.decode(trozo, {stream: true}); const lineas = resto.split("\n"); resto = lineas.pop();
      for(const l of lineas){ if(!l.startsWith("data:")) continue;
        try{ const ev = JSON.parse(l.slice(5)); if(ev.type === "content_block_delta" && ev.delta && typeof ev.delta.text === "string") res.write(ev.delta.text); }catch(_){} }
    }
  }catch(_){}
  res.end();
});
servidor.listen(PUERTO, () => console.log("Lumbre API escuchando en", PUERTO, "| modelo:", MODELO, "| orígenes:", ORIGENES.join(", ")));
