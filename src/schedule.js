// Agendamento e rótulos (IA / público infantil) do breieros-social.
// Funções puras: não fazem rede nem leem arquivos.

export const DEFAULT_TIMEZONE = "America/Sao_Paulo";

// Janela oficial da Meta para Reels agendados (video_state=SCHEDULED):
// scheduled_publish_time deve ser > 10 minutos a partir de agora e <= 29 dias.
export const FB_SCHEDULE_MIN_MINUTES = 10;
export const FB_SCHEDULE_MAX_DAYS = 29;

/** Converte flags/valores booleanos ("true", "false", true, ausente) em boolean. */
export function parseBool(value, { name = "flag", defaultValue = false } = {}) {
  if (value === undefined || value === null || value === "") return defaultValue;
  if (value === true || value === false) return value;
  const s = String(value).trim().toLowerCase();
  if (["true", "1", "yes", "sim"].includes(s)) return true;
  if (["false", "0", "no", "nao", "não"].includes(s)) return false;
  throw new Error(`--${name} inválido: "${value}". Use true ou false.`);
}

function assertTimeZone(tz) {
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: tz });
  } catch {
    throw new Error(`Fuso horário inválido: "${tz}". Use um nome IANA, ex.: America/Sao_Paulo.`);
  }
}

/** Offset (ms) do fuso no instante dado: hora local do fuso menos UTC. */
function tzOffsetMs(date, tz) {
  const dtf = new Intl.DateTimeFormat("en-US", {
    timeZone: tz, hourCycle: "h23",
    year: "numeric", month: "2-digit", day: "2-digit",
    hour: "2-digit", minute: "2-digit", second: "2-digit",
  });
  const p = Object.fromEntries(dtf.formatToParts(date).filter((x) => x.type !== "literal").map((x) => [x.type, x.value]));
  const asUtc = Date.UTC(+p.year, +p.month - 1, +p.day, +p.hour % 24, +p.minute, +p.second);
  return asUtc - Math.floor(date.getTime() / 1000) * 1000;
}

function zonedWallTimeToUtc(y, mo, d, h, mi, s, tz) {
  const wall = Date.UTC(y, mo - 1, d, h, mi, s);
  let guess = wall - tzOffsetMs(new Date(wall), tz);
  guess = wall - tzOffsetMs(new Date(guess), tz);
  const back = new Date(guess + tzOffsetMs(new Date(guess), tz));
  if (back.getTime() !== wall) {
    throw new Error(`Horário inexistente em ${tz} (mudança de horário de verão): ${y}-${String(mo).padStart(2, "0")}-${String(d).padStart(2, "0")} ${String(h).padStart(2, "0")}:${String(mi).padStart(2, "0")}`);
  }
  return new Date(guess);
}

function offsetString(ms) {
  const sign = ms < 0 ? "-" : "+";
  const abs = Math.abs(ms);
  const hh = String(Math.floor(abs / 3600000)).padStart(2, "0");
  const mm = String(Math.floor((abs % 3600000) / 60000)).padStart(2, "0");
  return sign + hh + ":" + mm;
}

/** Representa o instante como ISO-8601 com o offset do fuso informado. */
export function formatInTimeZone(date, tz = DEFAULT_TIMEZONE) {
  const off = tzOffsetMs(date, tz);
  const local = new Date(date.getTime() + off);
  return local.toISOString().slice(0, 19) + offsetString(off);
}

/** ISO-8601 UTC sem milissegundos (formato aceito por status.publishAt). */
export function toUtcIso(date) {
  return date.toISOString().replace(/\.\d{3}Z$/, "Z");
}

const ISO_RE = /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,3}))?)?\s*(Z|z|[+-]\d{2}:?\d{2})?$/;

/**
 * Interpreta a data/hora de agendamento.
 * - Com offset explícito (Z, -03:00, -0300): usa o offset.
 * - Sem offset: assume o fuso `timezone` (padrão America/Sao_Paulo).
 * Retorna { date, utc, local, timezone, unix } ou null se não houver agendamento.
 */
export function parseSchedule(input, { timezone = DEFAULT_TIMEZONE, now = new Date() } = {}) {
  if (input === undefined || input === null || input === false || input === "") return null;
  if (input === true) throw new Error("--schedule precisa de uma data/hora, ex.: --schedule \"2027-01-01T13:00:00-03:00\"");
  const raw = String(input).trim();
  const m = ISO_RE.exec(raw);
  if (!m) throw new Error(`Data de agendamento inválida: "${raw}". Use ISO-8601, ex.: 2027-01-01T13:00:00-03:00 ou 2027-01-01T13:00:00 (com --timezone).`);
  const [, ys, mos, ds, hs, mis, ss, , offRaw] = m;
  const [y, mo, d, h, mi, s] = [ys, mos, ds, hs, mis, ss ?? "0"].map(Number);
  const check = new Date(Date.UTC(y, mo - 1, d, h, mi, s));
  if (mo < 1 || mo > 12 || d < 1 || d > 31 || h > 23 || mi > 59 || s > 59 ||
      check.getUTCFullYear() !== y || check.getUTCMonth() !== mo - 1 || check.getUTCDate() !== d) {
    throw new Error(`Data de agendamento inválida: "${raw}" (dia/hora fora do calendário).`);
  }

  let date;
  let tzUsed;
  if (offRaw) {
    let offMin = 0;
    if (!/^z$/i.test(offRaw)) {
      const sign = offRaw[0] === "-" ? -1 : 1;
      const digits = offRaw.slice(1).replace(":", "");
      const oh = Number(digits.slice(0, 2));
      const om = Number(digits.slice(2));
      if (oh > 14 || om > 59) throw new Error(`Offset inválido em "${raw}".`);
      offMin = sign * (oh * 60 + om);
    }
    date = new Date(Date.UTC(y, mo - 1, d, h, mi, s) - offMin * 60000);
    tzUsed = timezone || DEFAULT_TIMEZONE;
    assertTimeZone(tzUsed);
  } else {
    tzUsed = timezone || DEFAULT_TIMEZONE;
    assertTimeZone(tzUsed);
    date = zonedWallTimeToUtc(y, mo, d, h, mi, s, tzUsed);
  }

  if (!(date.getTime() > now.getTime())) {
    throw new Error(`A data de agendamento precisa estar no futuro: ${formatInTimeZone(date, tzUsed)} (agora: ${formatInTimeZone(now, tzUsed)}).`);
  }
  return {
    date,
    utc: toUtcIso(date),
    local: formatInTimeZone(date, tzUsed),
    timezone: tzUsed,
    unix: Math.floor(date.getTime() / 1000),
  };
}

/** Valida a janela da Meta para Reels agendados (> 10 min e até 29 dias). */
export function checkFacebookScheduleWindow(schedule, now = new Date()) {
  if (!schedule) return;
  const diff = schedule.date.getTime() - now.getTime();
  if (diff <= FB_SCHEDULE_MIN_MINUTES * 60000) {
    throw new Error(`Facebook Reels: o agendamento precisa ser mais de ${FB_SCHEDULE_MIN_MINUTES} minutos no futuro (${schedule.local}).`);
  }
  if (diff > FB_SCHEDULE_MAX_DAYS * 86400000) {
    throw new Error(`Facebook Reels: o agendamento precisa estar dentro de ${FB_SCHEDULE_MAX_DAYS} dias (${schedule.local}).`);
  }
}

/** Junta --schedule e --scheduled-at (aliases). */
export function pickScheduleFlag(flags) {
  const a = flags.schedule;
  const b = flags["scheduled-at"] ?? flags.scheduled_at;
  if (a !== undefined && b !== undefined && String(a) !== String(b)) {
    throw new Error("--schedule e --scheduled-at foram informados com valores diferentes. Use apenas um.");
  }
  return a !== undefined ? a : b;
}
