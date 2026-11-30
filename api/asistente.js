// Asistente IA del Copiloto de Marketing (función de servidor de Vercel: POST /api/asistente).
// 1) Verifica la sesión de Supabase del usuario.  2) Recupera con su token los datos del escenario
// (las reglas RLS siguen aplicando) y calcula las métricas.  3) La IA (Gemini o Claude) responde usando solo esos datos.
// Variable de entorno en Vercel: GEMINI_API_KEY (plan gratuito) o ANTHROPIC_API_KEY.
import { bearer, usuario, sbFetch, contexto, generar, errorHttp, proveedorIA } from '../lib/copiloto.js';
import { leerCuerpo, escenarioValido, dentroDelLimite, exigirCaptcha, dentroDelTopeDiario, AVISO_TOPE_DIARIO, cabecerasApi } from '../lib/seguridad.js';

export const config = { maxDuration: 60 };

const MAX_POR_HORA = 40;  // límite de consultas a la IA por usuario y hora (controla el costo)

// Respaldo si aún no existe la tabla uso_api: cuenta las consultas registradas en log_ia.
async function consultasUltimaHora(user, token) {
  const desde = new Date(Date.now() - 3600e3).toISOString();
  const r = await sbFetch(`/rest/v1/log_ia?select=id&user_id=eq.${user.id}&created_at=gte.${encodeURIComponent(desde)}`, { token, headers: { Prefer: 'count=exact', Range: '0-0' } });
  return Number((r.headers.get('content-range') || '').split('/')[1]) || 0;
}

export default async function handler(req, res) {
  cabecerasApi(res);
  if (req.method !== 'POST') return res.status(405).json({ error: 'Usa POST.' });
  if (!proveedorIA()) return res.status(503).json({ error: 'El asistente IA no está configurado por ahora.' });

  const token = bearer(req);
  const user = await usuario(token);
  if (!user) return res.status(401).json({ error: 'Inicia sesión para usar el asistente.' });

  try {
    const body = leerCuerpo(req);
    const modo = body.modo === 'resumen' ? 'resumen' : 'pregunta';
    const pregunta = String(body.pregunta || '').trim().slice(0, 1000);
    if (modo === 'pregunta' && !pregunta) return res.status(400).json({ error: 'Escribe una pregunta.' });
    const escenario = escenarioValido(body.escenario);

    if (!(await dentroDelTopeDiario('asistente'))) return res.status(429).json({ error: AVISO_TOPE_DIARIO });
    // cada 5 consultas a la IA se pide de nuevo el CAPTCHA (lo valida el servidor)
    const captcha = await exigirCaptcha(req, user, body.captchaToken);
    if (captcha) return res.status(captcha.status).json(captcha.body);
    // el límite lo lleva el servidor: no depende de que el navegador registre la consulta
    const permitido = await dentroDelLimite(user, 'asistente', MAX_POR_HORA);
    if (permitido === false || (permitido === null && await consultasUltimaHora(user, token) >= MAX_POR_HORA)) {
      return res.status(429).json({ error: `Llegaste al límite de ${MAX_POR_HORA} consultas por hora. Intenta más tarde.` });
    }
    const ctx = await contexto(escenario, body.semana, { token });
    // indicación opcional para el briefing (por ejemplo, dictada por voz: «enfócate en Meta Ads»)
    const indicacion = modo === 'resumen' ? String(body.indicacion || '').replace(/\s+/g, ' ').trim().slice(0, 300) : '';
    const r = await generar({ modo, pregunta, historial: body.historial, ctx, indicacion });
    return res.status(200).json({ texto: r.texto, modelo: r.modelo, truncada: !!r.truncada, semana: ctx.semana, escenario: ctx.nombre });
  } catch (error) {
    return errorHttp(res, error);
  }
}
