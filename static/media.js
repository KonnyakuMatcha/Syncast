(function (global) {
  "use strict";

  const SYSTEM_AUDIO_BITRATE = 192_000;
  const OPUS_MUSIC_PARAMETERS = {
    stereo: "1",
    "sprop-stereo": "1",
    maxaveragebitrate: String(SYSTEM_AUDIO_BITRATE),
    maxplaybackrate: "48000",
    useinbandfec: "1",
    usedtx: "0",
  };

  function enhanceSystemAudio(description) {
    if (!description?.sdp) return description;
    const opus = description.sdp.match(/a=rtpmap:(\d+) opus\/48000\/2/i);
    if (!opus) return description;

    const payload = opus[1];
    const fmtpPattern = new RegExp(`^a=fmtp:${payload}\\s+([^\\r\\n]*)$`, "im");
    const existing = description.sdp.match(fmtpPattern);
    const preserved = (existing?.[1] || "")
      .split(";")
      .map((value) => value.trim())
      .filter(Boolean)
      .filter((value) => !Object.hasOwn(OPUS_MUSIC_PARAMETERS, value.split("=", 1)[0].toLowerCase()));
    const parameters = [
      ...preserved,
      ...Object.entries(OPUS_MUSIC_PARAMETERS).map(([key, value]) => `${key}=${value}`),
    ].join(";");
    const fmtp = `a=fmtp:${payload} ${parameters}`;

    const sdp = existing
      ? description.sdp.replace(fmtpPattern, fmtp)
      : description.sdp.replace(opus[0], `${opus[0]}\r\n${fmtp}`);
    return { type: description.type, sdp };
  }

  function getWindowAudioPreference(mode) {
    return mode === "system" ? "system" : "window";
  }

  function isIsolatedAudioSafe(displaySurface, windowAudioMode = "isolated") {
    return displaySurface === "browser"
      || (displaySurface === "window" && windowAudioMode === "isolated");
  }

  function isRelayCandidate(candidate) {
    return /\btyp relay\b/i.test(candidate?.candidate || "");
  }

  function stripRelayCandidates(description) {
    if (!description?.sdp) return description;
    const sdp = description.sdp
      .split("\r\n")
      .filter((line) => !(line.startsWith("a=candidate:") && /\btyp relay\b/i.test(line)))
      .join("\r\n");
    return { type: description.type, sdp };
  }

  function sdpIceUfrag(description) {
    const match = description?.sdp?.match(/^a=ice-ufrag:([^\r\n]+)/m);
    return match ? match[1].trim() : "";
  }

  function candidateUfrag(candidate) {
    if (!candidate) return "";
    if (typeof candidate.usernameFragment === "string" && candidate.usernameFragment) {
      return candidate.usernameFragment;
    }
    const match = String(candidate.candidate || "").match(/\bufrag\s+(\S+)/i);
    return match ? match[1] : "";
  }

  function parseCandidateInfo(candidate) {
    const text = String(candidate?.candidate || "");
    const typeMatch = text.match(/\btyp\s+(\S+)/i);
    const tokens = text.replace(/^candidate:/i, "").trim().split(/\s+/);
    const port = tokens.length >= 6 && /^\d+$/.test(tokens[5]) ? Number(tokens[5]) : 0;
    return {
      type: typeMatch ? typeMatch[1].toLowerCase() : "",
      address: tokens[4] || "",
      port,
      ufrag: candidateUfrag(candidate),
    };
  }

  const api = {
    SYSTEM_AUDIO_BITRATE,
    enhanceSystemAudio,
    getWindowAudioPreference,
    isIsolatedAudioSafe,
    isRelayCandidate,
    stripRelayCandidates,
    sdpIceUfrag,
    candidateUfrag,
    parseCandidateInfo,
  };
  global.SyncastMedia = api;
  if (typeof module !== "undefined" && module.exports) module.exports = api;
})(typeof globalThis !== "undefined" ? globalThis : window);
