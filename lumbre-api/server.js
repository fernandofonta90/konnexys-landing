// Lumbre API: puente mínimo entre la app web de Lumbre y la API de Anthropic.
// Sin dependencias (Node 18+). La clave vive solo en la variable de entorno ANTHROPIC_API_KEY.
"use strict";
const http = require("http");

const VERSION = "5";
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
  if(req.method === "GET" && (ruta === "/" || ruta === "/salud")) return fin(200, "Lumbre API en línea · versión " + VERSION + " · modelo " + MODELO);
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
  const base = {model: cuerpo.rapido ? MODELO_RAPIDO : MODELO, max_tokens: MAX_TOKENS, system: SISTEMA, stream: true};
  let texto = "", completo = false, motivo = "", intentos = 0;
  const escribir = t => { if(!res.headersSent) res.writeHead(200, Object.assign({"content-type": "text/plain; charset=utf-8", "cache-control": "no-store", "x-accel-buffering": "no", "x-lumbre": "2", "Access-Control-Expose-Headers": "x-lumbre"}, cors)); res.write(t); };
  // Hasta tres llamadas. Si Anthropic falla antes de escribir, se reintenta; si corta a media respuesta,
  // se le pide continuar desde lo ya escrito, para que la persona nunca reciba un mensaje a medias.
  while(!completo && intentos < 3 && !control.signal.aborted){
    if(intentos++ > 0) await new Promise(r => setTimeout(r, 700));
    const previo = texto.replace(/\s+$/, "");
    const mens = previo ? mensajes.concat([{role: "assistant", content: previo}]) : mensajes;
    let arriba;
    try{
      arriba = await fetch(DESTINO, {method: "POST", signal: control.signal, headers: {"content-type": "application/json", "x-api-key": CLAVE, "anthropic-version": "2023-06-01"}, body: JSON.stringify(Object.assign({messages: mens}, base))});
    }catch(e){ motivo = "red: " + (e && e.message); continue; }
    if(!arriba.ok || !arriba.body){
      motivo = "estado " + arriba.status + ": " + (await arriba.text().catch(() => "")).slice(0, 300);
      console.error("Lumbre: Anthropic respondió", motivo);
      if(arriba.status === 429 || arriba.status >= 500) continue;   // saturación o fallo temporal: reintenta
      break;                                                        // clave, modelo o solicitud inválidos: no sirve reintentar
    }
    if(previo && previo.length < texto.length){ /* los espacios finales recortados los repone la continuación */ texto = previo; }
    const dec = new TextDecoder(); let resto = "", fin_ok = false;
    try{
      for await (const trozo of arriba.body){
        resto += dec.decode(trozo, {stream: true}); const lineas = resto.split("\n"); resto = lineas.pop();
        for(const l of lineas){ if(!l.startsWith("data:")) continue;
          let ev; try{ ev = JSON.parse(l.slice(5)); }catch(_){ continue; }
          if(ev.type === "content_block_delta" && ev.delta && typeof ev.delta.text === "string" && ev.delta.text){ texto += ev.delta.text; escribir(ev.delta.text); }
          else if(ev.type === "message_stop") fin_ok = true;
          else if(ev.type === "error"){ motivo = "evento de error: " + JSON.stringify(ev.error || ev).slice(0, 300); console.error("Lumbre:", motivo); }
        }
      }
    }catch(e){ motivo = "corte de la respuesta: " + (e && e.message); if(!control.signal.aborted) console.error("Lumbre:", motivo); }
    if(fin_ok && texto) completo = true;
    else if(!motivo) motivo = texto ? "respuesta interrumpida" : "respuesta vacía";
    if(!completo && texto) console.error("Lumbre: respuesta a medias (" + texto.length + " caracteres), se pide continuar |", motivo);
  }
  if(res.headersSent){ if(completo) res.write("\u001e"); return res.end(); }   // \u001e = marca de respuesta completa
  if(control.signal.aborted) return;
  console.error("Lumbre: consulta sin respuesta |", motivo);
  return fin(/estado 429/.test(motivo) ? 429 : 502, "No se pudo consultar");
});
// Al redesplegar, Render avisa con SIGTERM: se dejan terminar las respuestas en curso antes de salir.
process.on("SIGTERM", () => { console.log("Lumbre API: cerrando tras terminar las respuestas en curso"); servidor.close(() => process.exit(0)); setTimeout(() => process.exit(0), 25000).unref(); });
servidor.listen(PUERTO, () => console.log("Lumbre API escuchando en", PUERTO, "| modelo:", MODELO, "| orígenes:", ORIGENES.join(", ")));
