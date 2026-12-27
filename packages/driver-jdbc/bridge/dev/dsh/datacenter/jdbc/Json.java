package dev.dsh.datacenter.jdbc;

import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;

/**
 * Minimal JSON reader and writer for the bridge (no dependencies, Java 11).
 *
 * <p>Parsed values are {@code Map<String, Object>} (insertion-ordered), {@code List<Object>},
 * {@code String}, {@code Long} or {@code Double}, {@code Boolean} and {@code null}. Writing accepts
 * the same shapes plus {@code Number} implementations generally; {@link RawCell}-style tagged
 * objects are ordinary maps the caller builds.
 */
final class Json {
  private Json() {}

  static Object parse(String text) {
    Parser parser = new Parser(text);
    parser.skipWs();
    Object value = parser.value();
    parser.skipWs();
    if (!parser.done()) throw new JsonError("trailing characters at " + parser.pos);
    return value;
  }

  @SuppressWarnings("unchecked")
  static Map<String, Object> parseObject(String text) {
    Object value = parse(text);
    if (!(value instanceof Map)) throw new JsonError("a JSON object was expected");
    return (Map<String, Object>) value;
  }

  static String write(Object value) {
    StringBuilder out = new StringBuilder(256);
    writeTo(out, value);
    return out.toString();
  }

  private static void writeTo(StringBuilder out, Object value) {
    if (value == null) {
      out.append("null");
    } else if (value instanceof String) {
      quote(out, (String) value);
    } else if (value instanceof Boolean) {
      out.append(((Boolean) value) ? "true" : "false");
    } else if (value instanceof Double || value instanceof Float) {
      double d = ((Number) value).doubleValue();
      if (Double.isNaN(d) || Double.isInfinite(d)) out.append("null");
      else out.append(d);
    } else if (value instanceof Number) {
      out.append(value.toString());
    } else if (value instanceof Map) {
      out.append('{');
      boolean first = true;
      for (Map.Entry<?, ?> entry : ((Map<?, ?>) value).entrySet()) {
        if (!first) out.append(',');
        first = false;
        quote(out, String.valueOf(entry.getKey()));
        out.append(':');
        writeTo(out, entry.getValue());
      }
      out.append('}');
    } else if (value instanceof Iterable) {
      out.append('[');
      boolean first = true;
      for (Object item : (Iterable<?>) value) {
        if (!first) out.append(',');
        first = false;
        writeTo(out, item);
      }
      out.append(']');
    } else if (value instanceof Object[]) {
      writeTo(out, List.of((Object[]) value));
    } else {
      quote(out, String.valueOf(value));
    }
  }

  private static void quote(StringBuilder out, String text) {
    out.append('"');
    for (int i = 0; i < text.length(); i++) {
      char c = text.charAt(i);
      switch (c) {
        case '"': out.append("\\\""); break;
        case '\\': out.append("\\\\"); break;
        case '\n': out.append("\\n"); break;
        case '\r': out.append("\\r"); break;
        case '\t': out.append("\\t"); break;
        case '\b': out.append("\\b"); break;
        case '\f': out.append("\\f"); break;
        default:
          if (c < 0x20) out.append(String.format("\\u%04x", (int) c));
          else out.append(c);
      }
    }
    out.append('"');
  }

  /** A linked map built from alternating key / value pairs; null values are skipped. */
  static Map<String, Object> obj(Object... pairs) {
    Map<String, Object> map = new LinkedHashMap<>();
    for (int i = 0; i + 1 < pairs.length; i += 2) {
      if (pairs[i + 1] != null) map.put((String) pairs[i], pairs[i + 1]);
    }
    return map;
  }

  static List<Object> array() { return new ArrayList<>(); }

  static final class JsonError extends RuntimeException {
    JsonError(String message) { super(message); }
  }

  private static final class Parser {
    final String text;
    int pos;

    Parser(String text) { this.text = text; }

    boolean done() { return pos >= text.length(); }

    void skipWs() {
      while (pos < text.length()) {
        char c = text.charAt(pos);
        if (c == ' ' || c == '\t' || c == '\n' || c == '\r') pos++;
        else break;
      }
    }

    char peek() {
      if (done()) throw new JsonError("unexpected end of input");
      return text.charAt(pos);
    }

    void expect(char c) {
      if (done() || text.charAt(pos) != c) throw new JsonError("expected '" + c + "' at " + pos);
      pos++;
    }

    Object value() {
      char c = peek();
      switch (c) {
        case '{': return object();
        case '[': return array();
        case '"': return string();
        case 't': literal("true"); return Boolean.TRUE;
        case 'f': literal("false"); return Boolean.FALSE;
        case 'n': literal("null"); return null;
        default: return number();
      }
    }

    void literal(String word) {
      if (!text.startsWith(word, pos)) throw new JsonError("bad literal at " + pos);
      pos += word.length();
    }

    Map<String, Object> object() {
      expect('{');
      Map<String, Object> map = new LinkedHashMap<>();
      skipWs();
      if (peek() == '}') { pos++; return map; }
      while (true) {
        skipWs();
        String key = string();
        skipWs();
        expect(':');
        skipWs();
        map.put(key, value());
        skipWs();
        char c = peek();
        pos++;
        if (c == '}') return map;
        if (c != ',') throw new JsonError("expected ',' or '}' at " + (pos - 1));
      }
    }

    List<Object> array() {
      expect('[');
      List<Object> list = new ArrayList<>();
      skipWs();
      if (peek() == ']') { pos++; return list; }
      while (true) {
        skipWs();
        list.add(value());
        skipWs();
        char c = peek();
        pos++;
        if (c == ']') return list;
        if (c != ',') throw new JsonError("expected ',' or ']' at " + (pos - 1));
      }
    }

    String string() {
      expect('"');
      StringBuilder sb = new StringBuilder();
      while (true) {
        if (done()) throw new JsonError("unterminated string");
        char c = text.charAt(pos++);
        if (c == '"') return sb.toString();
        if (c == '\\') {
          if (done()) throw new JsonError("unterminated escape");
          char e = text.charAt(pos++);
          switch (e) {
            case '"': sb.append('"'); break;
            case '\\': sb.append('\\'); break;
            case '/': sb.append('/'); break;
            case 'b': sb.append('\b'); break;
            case 'f': sb.append('\f'); break;
            case 'n': sb.append('\n'); break;
            case 'r': sb.append('\r'); break;
            case 't': sb.append('\t'); break;
            case 'u':
              if (pos + 4 > text.length()) throw new JsonError("bad unicode escape");
              sb.append((char) Integer.parseInt(text.substring(pos, pos + 4), 16));
              pos += 4;
              break;
            default: throw new JsonError("bad escape '\\" + e + "' at " + (pos - 2));
          }
        } else {
          sb.append(c);
        }
      }
    }

    Object number() {
      int start = pos;
      if (peek() == '-') pos++;
      while (!done() && "0123456789.eE+-".indexOf(text.charAt(pos)) >= 0) pos++;
      String token = text.substring(start, pos);
      if (token.isEmpty()) throw new JsonError("bad number at " + start);
      if (token.indexOf('.') < 0 && token.indexOf('e') < 0 && token.indexOf('E') < 0) {
        try { return Long.parseLong(token); } catch (NumberFormatException ignored) { /* fall through to double */ }
      }
      try { return Double.parseDouble(token); } catch (NumberFormatException e) { throw new JsonError("bad number '" + token + "'"); }
    }
  }
}
