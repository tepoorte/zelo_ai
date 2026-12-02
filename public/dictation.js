const formats = ["audio/webm;codecs=opus", "audio/mp4", "audio/ogg;codecs=opus", "audio/webm", "audio/ogg"];
const maxBytes = 8 * 1024 * 1024;
const maxDuration = 120_000;

function release(stream) {
  for (const track of stream?.getTracks() ?? []) track.stop();
}

function unavailableMessage() {
  if (!window.isSecureContext) return "Le micro nécessite une connexion HTTPS ou localhost.";
  if (!navigator.mediaDevices?.getUserMedia || !window.MediaRecorder)
    return "La dictée est indisponible dans ce navigateur.";
  if (MediaRecorder.isTypeSupported && !formats.some(type => MediaRecorder.isTypeSupported(type)))
    return "Ce navigateur ne propose pas de format audio compatible.";
  return "";
}

function microphoneError(error) {
  if (error.name === "NotAllowedError" || error.name === "SecurityError")
    return "Autorise l’accès au micro dans les réglages du navigateur pour dicter un message.";
  if (error.name === "NotFoundError") return "Aucun micro n’est disponible.";
  if (error.name === "NotReadableError") return "Le micro est occupé ou indisponible.";
  return "La dictée a été interrompue. Réessaie ou écris ton message.";
}

function transcriptionError(status) {
  if (status === 401 || status === 412) return "Reconnecte-toi à ton compte Zélo pour utiliser la dictée.";
  if (status === 402 || status === 429) return "La transcription est indisponible pour le moment. Tu peux écrire ton message.";
  if (status === 413) return "L’enregistrement est trop long. Essaie une dictée plus courte.";
  if (status === 415) return "Le format enregistré par ce navigateur est incompatible avec la dictée.";
  if (status === 400 || status === 422) return "Je n’ai pas pu transcrire cet enregistrement. Vérifie le micro et réessaie.";
  return "La transcription est indisponible. Ton brouillon est conservé.";
}

function insertText(field, clip, text) {
  const before = field.value.slice(0, clip.start);
  const after = field.value.slice(clip.end);
  const spaceBefore = before && !/[\s'’(-]$/u.test(before) && !/^[.,!?…)]/u.test(text);
  const spaceAfter = after && !/^[\s.,!?…)]/u.test(after) && !/[\s'’(-]$/u.test(text);
  const insert = (spaceBefore ? " " : "") + text + (spaceAfter ? " " : "");
  if (before.length + insert.length + after.length > field.maxLength) return false;
  field.setRangeText(insert, clip.start, clip.end, "end");
  field.dispatchEvent(new Event("input", { bubbles: true }));
  return true;
}

export function setupDictation({ state, openAccount, changed, transcribe }) {
  const mic = document.getElementById("dictate");
  const cancelButton = document.getElementById("dictation-cancel");
  const status = document.getElementById("dictation-status");
  const overflow = document.getElementById("dictation-overflow");
  const field = document.getElementById("question");
  const unsupported = unavailableMessage();
  let current = null;

  function refresh() {
    const app = state();
    const unavailable = unsupported || (app.voiceConfigured === false || app.ready === false
      ? "La dictée est momentanément indisponible." : "");
    const recording = current?.phase === "recording";
    mic.disabled = current ? !recording : !!(unavailable || app.busy || app.pending);
    const label = recording ? "Arrêter et transcrire" : unavailable || "Dicter un message";
    mic.title = label;
    mic.setAttribute("aria-label", label);
    mic.setAttribute("aria-pressed", String(recording));
    cancelButton.hidden = !current;
  }

  function finish(clip, message) {
    if (current !== clip) return;
    current = null;
    clearTimeout(clip.timer);
    clip.controller.abort();
    if (clip.recorder?.state === "recording") clip.recorder.stop();
    release(clip.stream);
    clip.stream = null;
    clip.chunks.length = 0;
    status.textContent = message;
    changed();
  }

  function reset() {
    if (current) finish(current, "");
    status.textContent = "";
    overflow.value = "";
    overflow.hidden = true;
  }

  async function upload(clip) {
    if (current !== clip) return;
    clearTimeout(clip.timer);
    release(clip.stream);
    clip.stream = null;
    if (clip.phase !== "stopping") {
      finish(clip, "L’enregistrement s’est interrompu. Tu peux recommencer la dictée.");
      return;
    }
    const type = clip.chunks[0]?.type || clip.recorder.mimeType;
    if (!clip.bytes || !/^audio\/(webm|mp4|ogg)(;|$)/i.test(type)) {
      finish(clip, "Aucun enregistrement compatible reçu. Vérifie le micro puis réessaie.");
      return;
    }
    const blob = new Blob(clip.chunks, { type });
    clip.chunks.length = 0;
    clip.phase = "transcribing";
    clip.timer = setTimeout(() => finish(clip, "La transcription a pris trop de temps. Ton brouillon est conservé."), 120_000);
    status.textContent = "Transcription en cours…";
    changed();
    try {
      const data = await transcribe(blob, clip.principal, clip.controller.signal);
      if (current !== clip) return;
      if (state().principal !== clip.principal || state().version !== clip.version) {
        reset();
        return;
      }
      const text = typeof data.text === "string" && data.text.trim();
      if (!text) { finish(clip, "Aucune parole reconnue. Tu peux recommencer."); return; }
      if (field.value !== clip.draft || !insertText(field, clip, text)) {
        // Preserve both texts if another control edited the field or the combined message is too long.
        overflow.value = text;
        overflow.hidden = false;
        finish(clip, "Copie le passage à garder dans ton brouillon (5 000 caractères maximum).");
        overflow.focus();
      } else {
        finish(clip, "Dictée ajoutée. Tu peux la relire et la modifier avant l’envoi.");
        field.focus();
      }
    } catch (error) {
      finish(clip, transcriptionError(error.status));
    }
  }

  function stopForTranscription(clip) {
    if (current !== clip || clip.phase !== "recording") return;
    clip.phase = "stopping";
    clearTimeout(clip.timer);
    clip.recorder.stop();
    changed();
  }

  async function record() {
    if (current) { stopForTranscription(current); return; }
    const app = state();
    if (unsupported || app.voiceConfigured === false || app.ready === false || app.busy || app.pending) return;
    if (!app.principal) { openAccount(); return; }
    reset();
    const clip = { phase: "requesting", principal: app.principal, version: app.version,
      start: field.selectionStart, end: field.selectionEnd, draft: field.value,
      chunks: [], bytes: 0, controller: new AbortController() };
    current = clip;
    status.textContent = "Autorise le micro pour dicter. OpenAI transcrit l’audio quand tu termines.";
    changed();
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true, video: false });
      if (current !== clip) { release(stream); return; }
      clip.stream = stream;
      const type = formats.find(value => MediaRecorder.isTypeSupported?.(value));
      const recorder = new MediaRecorder(stream, type ? { mimeType: type, audioBitsPerSecond: 64_000 } : undefined);
      clip.recorder = recorder;
      recorder.ondataavailable = ({ data }) => {
        if (current !== clip || !data.size) return;
        clip.bytes += data.size;
        if (clip.bytes > maxBytes) { finish(clip, transcriptionError(413)); return; }
        clip.chunks.push(data);
      };
      recorder.onerror = () => finish(clip, "Le micro s’est interrompu. Ton brouillon est conservé.");
      recorder.onstop = () => { void upload(clip); };
      recorder.start(1000);
      clip.phase = "recording";
      clip.timer = setTimeout(() => stopForTranscription(clip), maxDuration);
      status.textContent = "Enregistrement en cours. Appuie sur Arrêter pour transcrire (2 min maximum).";
      changed();
    } catch (error) { finish(clip, microphoneError(error)); }
  }

  function cancel() {
    if (!current) return;
    finish(current, "Dictée annulée.");
    field.focus();
  }
  mic.addEventListener("click", record);
  cancelButton.addEventListener("click", cancel);
  document.addEventListener("keydown", event => {
    if (current && event.key === "Escape") { event.preventDefault(); cancel(); }
  });
  window.addEventListener("pagehide", reset);
  refresh();
  return { get active() { return !!current; }, refresh, reset };
}
