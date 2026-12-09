import { Transform, TransformCallback } from "stream";
import { StringDecoder } from "string_decoder";

/**
 * Masks the nginx log before it is served publicly.
 *
 * The nginx log is the only log on a node that records who called it, so it is the only
 * one that can expose a person: every caller's IP, whatever they put in a query string,
 * and the page they came from. The rest of it - which paths are called, how often, and
 * what they answered - is what the status page and v5-pulse use, and is safe to publish.
 *
 * So the public copy keeps the shape of every line and only blurs the person:
 *   - every IP is cut to its /24 (`186.241.117.x`), enough to tell one caller from another,
 *     not enough to point at a home or an office;
 *   - query strings are removed, except `src=`, which our own clients set to name themselves;
 *   - the referer and X-Forwarded-For are dropped, and so is the basic-auth user.
 *
 * The full log is untouched: Docker keeps it, and an operator reads it over SSH with
 * `docker logs nginx`. Nothing here needs a secret or an allowlist, so every node serves
 * the same masked view to everyone.
 *
 * Fail closed: a line that is neither an access line nor an nginx error/warn line is
 * dropped rather than passed through, because an unknown shape might carry an IP we do not
 * know how to find.
 */

/** Docker's prefix when the caller asked for `timestamps=1`. */
const DOCKER_TIMESTAMP = /^(\d{4}-\d{2}-\d{2}T[0-9:.]+Z )?(.*)$/s;

/**
 * nginx's default `main` format:
 * $remote_addr - $remote_user [$time_local] "$request" $status $body_bytes_sent
 * "$http_referer" "$http_user_agent" "$http_x_forwarded_for"
 * nginx escapes `"` inside these fields as \x22, so a quoted field never holds a raw quote.
 */
const ACCESS =
  /^(\S+) - (\S+) \[([^\]]+)\] "([^"]*)" (\d{3}) (\d+) "([^"]*)" "([^"]*)"(?: "([^"]*)")?$/;

/** `2026/12/05 13:56:03 [error] ...` and the other levels nginx writes to its error log. */
const ERROR_LINE = /^\d{4}\/\d{2}\/\d{2} \d{2}:\d{2}:\d{2} \[(debug|info|notice|warn|error|crit|alert|emerg)\] /;

const IPV4 = /\b(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})\b/g;
/**
 * nginx listens on IPv4 only today, so an IPv6 address should never appear. If one does,
 * it is in the client field, which is masked by position; a free-text search for IPv6
 * would also match the time of day ("13:56:03").
 */
const CLIENT_FIELD = /client: ([^,\s]+)/g;

const MAX_USER_AGENT = 200;

export function maskIp(ip: string): string {
  const v4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(ip);
  if (v4) {
    return `${v4[1]}.${v4[2]}.${v4[3]}.x`;
  }
  if (ip.includes(":")) {
    // Keep the first 48 bits, the usual size of one site's allocation.
    const groups = ip.split(":").filter((g) => g !== "");
    return `${groups.slice(0, 3).join(":")}::x`;
  }
  return "-";
}

function maskIpsIn(text: string): string {
  return text
    .replace(CLIENT_FIELD, (_m, ip: string) => `client: ${maskIp(ip)}`)
    .replace(IPV4, (_m, a, b, c) => `${a}.${b}.${c}.x`);
}

/** `/path?a=1&src=status` -> `/path?src=status`; `/path?a=1` -> `/path`. */
export function stripQuery(target: string): string {
  const q = target.indexOf("?");
  if (q < 0) {
    return target;
  }
  const path = target.slice(0, q);
  const src = /(?:^|&)src=([A-Za-z0-9_.-]{1,32})(?:&|$)/.exec(target.slice(q + 1));
  return src ? `${path}?src=${src[1]}` : path;
}

/**
 * A request line we can read is `METHOD target PROTOCOL`. Anything else - a TLS handshake
 * sent to port 80, `PRI * HTTP/2.0` - keeps no detail beyond the fact that it was malformed.
 */
function maskRequest(request: string): string {
  const parts = /^([A-Z]{1,16}) (\S+) (HTTP\/[0-9.]+)$/.exec(request);
  if (!parts) {
    return request === "-" ? "-" : "(malformed)";
  }
  return `${parts[1]} ${stripQuery(parts[2])} ${parts[3]}`;
}

/** Returns the masked line, or null when the line must not be published. */
export function maskNginxLine(line: string): string | null {
  const [, prefix = "", body] = DOCKER_TIMESTAMP.exec(line) as RegExpExecArray;

  const access = ACCESS.exec(body);
  if (access) {
    const [, ip, , time, request, status, bytes, , userAgent] = access;
    const ua = maskIpsIn(userAgent).slice(0, MAX_USER_AGENT);
    return `${prefix}${maskIp(ip)} - - [${time}] "${maskRequest(request)}" ${status} ${bytes} "-" "${ua}" "-"`;
  }

  if (ERROR_LINE.test(body)) {
    const masked = maskIpsIn(body)
      .replace(/, referrer: "[^"]*"/, "")
      .replace(/(request|upstream): "([^"]*)"/g, (_m, key: string, value: string) => {
        if (key === "request") {
          return `request: "${maskRequest(value)}"`;
        }
        return `upstream: "${stripQuery(value)}"`;
      });
    return `${prefix}${masked}`;
  }

  return null;
}

/**
 * Applies maskNginxLine to a byte stream, line by line. Lines can span chunks, so the
 * unfinished tail of each chunk is carried to the next.
 */
export class NginxLogMasker extends Transform {
  private pending = "";
  // A multi-byte character can be split across two chunks.
  private decoder = new StringDecoder("utf8");

  _transform(chunk: Buffer, _encoding: BufferEncoding, done: TransformCallback): void {
    const text = this.pending + this.decoder.write(chunk);
    const lines = text.split("\n");
    this.pending = lines.pop() as string;
    this.pushLines(lines);
    done();
  }

  _flush(done: TransformCallback): void {
    this.pending += this.decoder.end();
    if (this.pending !== "") {
      this.pushLines([this.pending]);
    }
    this.pending = "";
    done();
  }

  private pushLines(lines: string[]): void {
    const out: string[] = [];
    for (const line of lines) {
      const masked = maskNginxLine(line.replace(/\r$/, ""));
      if (masked !== null) {
        out.push(masked + "\n");
      }
    }
    if (out.length > 0) {
      this.push(out.join(""));
    }
  }
}
