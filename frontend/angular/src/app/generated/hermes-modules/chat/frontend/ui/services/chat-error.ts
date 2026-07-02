/**
 * Gateway / LLM error classification.
 *
 * All error strings coming from the OpenClaw gateway pass through
 * `classifyGatewayError` before being shown to the user.  The function maps
 * raw technical messages to structured, user-friendly objects.
 */

export type ErrorCode =
  | 'gateway_starting' // gateway process is starting / warming up
  | 'llm_unavailable'   // 502 / 503 from the LLM backend
  | 'llm_overloaded'    // 429 / rate-limit / quota exceeded
  | 'timeout'           // no response within the allowed window
  | 'connection'        // WebSocket lost / network failure
  | 'auth'              // 401 / 403 / invalid API key
  | 'context_limit'     // context window exceeded
  | 'unknown';

export interface ChatError {
  code: ErrorCode;
  title: string;
  message: string;
  technical?: string;
}

// ── Classification rules ────────────────────────────────────────────────────

interface Rule {
  pattern: RegExp;
  code: ErrorCode;
  title: string;
  message: string;
}

const RULES: Rule[] = [
  {
    pattern: /websocket|connection.?(lost|closed|error|refused)|econnrefused|connect call failed|errno 111|network/i,
    code: 'connection',
    title: 'Connexion interrompue',
    message: 'La connexion au gateway a été perdue.',
  },
  {
    pattern:
      /timeout waiting for gateway start|gateway.*(starting|start|boot|initializ|warm)|did not become ready|still starting/i,
    code: 'gateway_starting',
    title: 'Gateway en démarrage',
    message: 'Le gateway de session démarre. Réessaie dans quelques secondes.',
  },
  {
    pattern: /502|bad.?gateway|no body/i,
    code: 'llm_unavailable',
    title: 'Modèle indisponible',
    message: 'Le serveur LLM ne répond pas. Vérifie qu\'il est bien démarré.',
  },
  {
    pattern: /503|service.?unavailable/i,
    code: 'llm_unavailable',
    title: 'Service indisponible',
    message: 'Le service LLM est temporairement hors ligne.',
  },
  {
    pattern: /429|rate.?limit|quota|too many request/i,
    code: 'llm_overloaded',
    title: 'Limite atteinte',
    message: 'Trop de requêtes. Patiente quelques secondes avant de réessayer.',
  },
  {
    pattern: /context.?(window|length|limit)|too.?long|max.?token/i,
    code: 'context_limit',
    title: 'Contexte trop long',
    message: 'La conversation est trop longue pour le modèle. Crée une nouvelle conversation.',
  },
  {
    pattern: /401|403|unauthorized|forbidden|invalid.*(key|token|api)/i,
    code: 'auth',
    title: 'Erreur d\'authentification',
    message: 'La clé API est invalide ou expirée.',
  },
  {
    pattern: /timeout|timed.?out/i,
    code: 'timeout',
    title: 'Délai dépassé',
    message: 'Le runtime n\'a pas répondu à temps. Réessaie.',
  },
];

// ── Public API ──────────────────────────────────────────────────────────────

export function classifyGatewayError(raw: unknown): ChatError {
  const str = normalizeErrorString(raw);

  for (const rule of RULES) {
    if (rule.pattern.test(str)) {
      return {
        code: rule.code,
        title: rule.title,
        message: rule.message,
        technical: str || undefined,
      };
    }
  }

  return {
    code: 'unknown',
    title: 'Erreur inattendue',
    message: 'Une erreur s\'est produite. Réessaie.',
    technical: str || undefined,
  };
}

/** Timeout error pre-built for convenience. */
export const TIMEOUT_ERROR: ChatError = classifyGatewayError('timeout');

function normalizeErrorString(raw: unknown): string {
  if (typeof raw === 'string') {
    return raw;
  }

  if (raw instanceof Error) {
    return raw.message || String(raw);
  }

  if (raw && typeof raw === 'object') {
    const candidate = raw as Record<string, unknown>;
    const parts: string[] = [];

    const status = typeof candidate['status'] === 'number' ? candidate['status'] : null;
    const statusText =
      typeof candidate['statusText'] === 'string' ? candidate['statusText'] : null;
    if (status !== null) {
      parts.push(`HTTP ${status}${statusText ? ` ${statusText}` : ''}`);
    }

    pushString(parts, candidate['message']);
    pushString(parts, candidate['error']);

    const nested = candidate['error'];
    if (nested && typeof nested === 'object' && !Array.isArray(nested)) {
      const nestedRecord = nested as Record<string, unknown>;
      pushString(parts, nestedRecord['detail']);
      pushString(parts, nestedRecord['message']);
      pushString(parts, nestedRecord['error']);
    }

    if (parts.length > 0) {
      return parts.join(' | ');
    }
  }

  return JSON.stringify(raw ?? '');
}

function pushString(parts: string[], value: unknown): void {
  if (typeof value !== 'string') {
    return;
  }
  const normalized = value.trim();
  if (!normalized) {
    return;
  }
  if (!parts.includes(normalized)) {
    parts.push(normalized);
  }
}
