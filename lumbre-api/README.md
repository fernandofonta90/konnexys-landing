# Lumbre API

Puente mínimo entre la app web de Lumbre (`/lumbre`) y la API de Anthropic. La app estática no puede guardar
una clave, así que el consejero, las reflexiones y las guías pasan por este servicio.

Sin dependencias: Node 18 o superior y `node server.js`.

## Crear el servicio en Render

1. **New + → Web Service** y conecta el repositorio `fernandofonta90/konnexys-landing`.
2. **Root Directory:** `lumbre-api` · **Build Command:** vacío · **Start Command:** `node server.js`.
3. En **Environment** agrega `ANTHROPIC_API_KEY` con tu clave. Es la única variable obligatoria.
4. Cuando quede en línea, copia su URL (por ejemplo `https://lumbre-api-xxxx.onrender.com`) y ponla en
   [`lumbre/config.json`](../lumbre/config.json): `{ "api": "https://…" }`. Con `api` vacío la app funciona,
   pero sin consejero ni reflexiones.

Comprueba con `GET /salud`, que responde `Lumbre API en línea`.

## Variables opcionales

| Variable | Por defecto | Para qué |
|---|---|---|
| `LUMBRE_MODELO` | `claude-haiku-5-5` | Modelo de las respuestas |
| `LUMBRE_ORIGENES` | `https://konnexys.com,https://www.konnexys.com` | Sitios autorizados a llamar al servicio |
| `LUMBRE_TOPE_DIARIO` | `1500` | Consultas totales por día |
| `LUMBRE_TOPE_IP_10MIN` | `20` | Consultas por persona cada 10 minutos |
| `LUMBRE_TOPE_IP_DIA` | `120` | Consultas por persona por día |
| `YOUVERSION_APP_KEY` | — | App Key de YouVersion Platform; habilita `/v1/biblias` y `/v1/pasaje` (versiones con licencia, solo en línea) |

## Qué protege y qué no

- La clave nunca sale del servidor y cada respuesta está limitada a 900 tokens.
- Solo acepta el encabezado `Origin` de los sitios autorizados, y aplica los topes de arriba. Los topes viven
  en memoria: se reinician cuando el servicio se reinicia.
- No hay cuentas de usuario. Quien falsifique el `Origin` desde fuera de un navegador puede consumir hasta el
  tope diario; ese tope es el límite real de gasto, así que ajústalo a lo que estés dispuesto a pagar.
- No guarda conversaciones. Los mensajes se envían a Anthropic para generar la respuesta y no se registran aquí.
- En el plan gratuito de Render el servicio se duerme sin uso: la primera consulta tras un rato puede tardar
  cerca de un minuto.
