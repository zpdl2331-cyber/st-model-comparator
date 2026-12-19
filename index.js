import { extension_settings, getContext } from "../../../extensions.js";
import { POPUP_TYPE, callGenericPopup } from "../../../popup.js";
import {
  saveSettingsDebounced,
  characters,
  this_chid,
  chat,
  user_avatar,
  name1,
  name2,
  getRequestHeaders,
  saveChatConditional,
  reloadCurrentChat,
  messageFormatting,
} from "../../../../script.js";
import { power_user } from "../../../power-user.js";

const MODULE_NAME = "model_comparator";

const DEFAULT_SETTINGS = {
  showInWandMenu: true,
  analyzerProfileId: "",
  selectedProfileIds: [],
  blindMode: false,
  autoReportMode: "none",
};

const STORAGE_KEY = "mcmp_saved_v1";
let isModalOpen = false;
let liveCompUI = null;

function loadSavedComp() {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    return raw ? JSON.parse(raw) : null;
  } catch {
    return null;
  }
}

const initialSaved = loadSavedComp();
const mcmpState = {
  candidates: Array.isArray(initialSaved?.candidates) ? initialSaved.candidates : [],
  isRevealed: Boolean(initialSaved?.isRevealed),
  showingTranslatedCards: Boolean(initialSaved?.showingTranslatedCards),
  runningGen: false,
  customPrompt: initialSaved?.customPrompt || "",
  usedCustomPrompt: initialSaved?.usedCustomPrompt || "",
  reports: {
    orig: { text: initialSaved?.reports?.orig?.text || "", running: false },
    tr: { text: initialSaved?.reports?.tr?.text || "", running: false },
    dual: { text: initialSaved?.reports?.dual?.text || "", running: false },
  },
};

function saveCompState() {
  try {
    localStorage.setItem(
      STORAGE_KEY,
      JSON.stringify({
        candidates: mcmpState.candidates,
        isRevealed: mcmpState.isRevealed,
        showingTranslatedCards: mcmpState.showingTranslatedCards,
        customPrompt: mcmpState.customPrompt,
        usedCustomPrompt: mcmpState.usedCustomPrompt,
        reports: {
          orig: { text: mcmpState.reports.orig.text || "" },
          tr: { text: mcmpState.reports.tr.text || "" },
          dual: { text: mcmpState.reports.dual.text || "" },
        },
      })
    );
  } catch {
    // ignore quota errors
  }
}

function playDoneChime() {
  try {
    const AudioCtx = window.AudioContext || window.webkitAudioContext;
    if (!AudioCtx) return;
    const ctx = new AudioCtx();
    const now = ctx.currentTime;
    const notes = [523.25, 659.25];
    notes.forEach((freq, i) => {
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.type = "sine";
      osc.frequency.setValueAtTime(freq, now + i * 0.11);
      gain.gain.setValueAtTime(0.001, now + i * 0.11);
      gain.gain.exponentialRampToValueAtTime(0.08, now + i * 0.11 + 0.02);
      gain.gain.exponentialRampToValueAtTime(0.001, now + i * 0.11 + 0.28);
      osc.connect(gain);
      gain.connect(ctx.destination);
      osc.start(now + i * 0.11);
      osc.stop(now + i * 0.11 + 0.3);
    });
    setTimeout(() => ctx.close?.().catch(() => {}), 800);
  } catch {
    // ignore audio block
  }
}

function notifyCompDone(label) {
  if (isModalOpen) return;
  playDoneChime();
  toastr.success(
    `${label} 완료! (여기를 눌러 결과 보기)`,
    "⚖️ 모델 비교기",
    {
      timeOut: 9000,
      onclick: () => openComparatorModal(),
    }
  );
}

function getSettings() {
  if (!extension_settings[MODULE_NAME]) {
    extension_settings[MODULE_NAME] = { ...DEFAULT_SETTINGS };
  }
  const s = extension_settings[MODULE_NAME];
  for (const [k, v] of Object.entries(DEFAULT_SETTINGS)) {
    if (s[k] === undefined) s[k] = v;
  }
  if (!Array.isArray(s.selectedProfileIds)) s.selectedProfileIds = [];
  return s;
}

function saveSettings() {
  saveSettingsDebounced();
}

function getExtensionFolderName() {
  try {
    const url = new URL(import.meta.url);
    const parts = url.pathname.split("/").filter(Boolean);
    const idx = parts.lastIndexOf("third-party");
    if (idx !== -1 && parts[idx + 1]) {
      return decodeURIComponent(parts[idx + 1]);
    }
    if (parts.length >= 2) {
      return decodeURIComponent(parts[parts.length - 2]);
    }
  } catch (err) {
    console.warn(`[${MODULE_NAME}] 폴더명 추론 실패:`, err);
  }
  return "st-model-comparator";
}

function getProfileOptions() {
  const ctx = getContext();
  const cm = ctx?.extensionSettings?.connectionManager;
  const profiles = Array.isArray(cm?.profiles) ? cm.profiles : [];
  return profiles.map((p) => ({
    id: p.id,
    name: p.name || p.id,
    selected: p.id === cm?.selectedProfile,
  }));
}

function resolveAnalyzerProfileId() {
  const s = getSettings();
  const profiles = getProfileOptions();
  if (s.analyzerProfileId && profiles.some((p) => p.id === s.analyzerProfileId)) {
    return s.analyzerProfileId;
  }
  const active = profiles.find((p) => p.selected);
  return active ? active.id : profiles[0]?.id || "";
}

function populateAnalyzerSelect(selectEl) {
  if (!selectEl) return;
  const s = getSettings();
  const profiles = getProfileOptions();
  selectEl.innerHTML = "";
  if (profiles.length === 0) {
    const opt = document.createElement("option");
    opt.value = "";
    opt.textContent = "연결 프로필 없음";
    selectEl.appendChild(opt);
    return;
  }
  const activeOpt = document.createElement("option");
  activeOpt.value = "";
  const activeProfile = profiles.find((p) => p.selected);
  activeOpt.textContent = activeProfile
    ? `현재 프로필 (${activeProfile.name})`
    : "현재 프로필 사용";
  selectEl.appendChild(activeOpt);

  for (const p of profiles) {
    const opt = document.createElement("option");
    opt.value = p.id;
    opt.textContent = p.name;
    if (s.analyzerProfileId === p.id) opt.selected = true;
    selectEl.appendChild(opt);
  }
}

function extractStreamDelta(chunk) {
  if (!chunk) return "";
  if (typeof chunk === "string") return chunk;
  return (
    chunk?.choices?.[0]?.delta?.content ??
    chunk?.choices?.[0]?.message?.content ??
    chunk?.delta?.text ??
    chunk?.content ??
    chunk?.text ??
    ""
  );
}

function extractCompleteText(res) {
  if (!res) return "";
  if (typeof res === "string") return res;
  return (
    res?.content ??
    res?.choices?.[0]?.message?.content ??
    res?.text ??
    ""
  );
}

async function sendToProfile(profileId, messages, { includePreset = false, maxTokens = 2400, temperature, onDelta, signal } = {}) {
  const ctx = getContext();
  const svc = ctx?.ConnectionManagerRequestService;
  if (!svc || typeof svc.sendRequest !== "function") {
    throw new Error("ConnectionManagerRequestService를 찾을 수 없습니다.");
  }

  const override = temperature !== undefined ? { temperature } : {};
  if (typeof onDelta === "function") {
    try {
      const streamRes = await svc.sendRequest(
        profileId,
        messages,
        maxTokens,
        { stream: true, signal, extractData: true, includePreset, includeInstruct: includePreset },
        { ...override, stream: true }
      );
      if (streamRes && typeof streamRes[Symbol.asyncIterator] === "function") {
        let full = "";
        for await (const chunk of streamRes) {
          if (signal?.aborted) break;
          const delta = extractStreamDelta(chunk);
          if (delta) {
            full += delta;
            onDelta(full);
          }
        }
        if (signal?.aborted) {
          const e = new Error("Aborted");
          e.name = "AbortError";
          throw e;
        }
        if (full.trim()) return full.trim();
      } else {
        const direct = extractCompleteText(streamRes);
        if (direct.trim()) {
          onDelta(direct.trim());
          return direct.trim();
        }
      }
    } catch (err) {
      if (signal?.aborted || err?.name === "AbortError") throw err;
      console.warn(`[${MODULE_NAME}] 스트리밍 실패, 일반 요청으로 전환:`, err);
    }
  }

  if (signal?.aborted) {
    const e = new Error("Aborted");
    e.name = "AbortError";
    throw e;
  }

  const res = await svc.sendRequest(
    profileId,
    messages,
    maxTokens,
    { stream: false, signal, extractData: true, includePreset, includeInstruct: includePreset },
    { ...override, stream: false }
  );
  const text = extractCompleteText(res).trim();
  if (!text) throw new Error("빈 응답을 반환했습니다.");
  if (typeof onDelta === "function") onDelta(text);
  return text;
}

function stripThinkingAndNoise(text) {
  return String(text || "")
    .replace(/<details[\s\S]*?<\/details>/gi, "")
    .replace(/<think[\s\S]*?<\/think>/gi, "")
    .trim();
}

function buildComparisonMessages(customPromptText = "") {
  const chid = Number(this_chid);
  const char = Number.isInteger(chid) && chid >= 0 ? characters[chid] : null;
  const messages = [];

  if (char) {
    const personaDesc = power_user?.persona_descriptions?.[user_avatar]?.description || "";
    const sysParts = [
      `[Character: ${char.name || name2 || "Character"}]`,
      char.description ? `Description:\n${char.description}` : "",
      char.personality ? `Personality:\n${char.personality}` : "",
      char.scenario ? `Scenario:\n${char.scenario}` : "",
      personaDesc ? `[User (${name1 || "User"}) Persona]\n${personaDesc}` : "",
    ].filter(Boolean);
    if (sysParts.length > 0) {
      messages.push({ role: "system", content: sysParts.join("\n\n") });
    }
  }

  if (Array.isArray(chat) && chat.length > 0) {
    // Exclude trailing AI message so models generate fresh alternatives for the same turn
    const endIdx = !chat[chat.length - 1]?.is_user ? chat.length - 1 : chat.length;
    const recent = chat.slice(Math.max(0, endIdx - 18), endIdx);
    for (const m of recent) {
      if (m?.is_system) continue;
      const cleaned = stripThinkingAndNoise(m?.mes);
      if (!cleaned) continue;
      messages.push({
        role: m.is_user ? "user" : "assistant",
        content: cleaned,
      });
    }
  }

  if (customPromptText.trim()) {
    messages.push({ role: "user", content: customPromptText.trim() });
  } else if (messages.filter((m) => m.role !== "system").length === 0) {
    messages.push({
      role: "user",
      content: "Continue the scene naturally in character.",
    });
  }

  return messages;
}

function renderReportHtml(el, mdText) {
  if (!el) return;
  try {
    let html = typeof messageFormatting === "function" ? messageFormatting(mdText, "", false, false, null) : escapeHtml(mdText);
    html = html.replace(/<table([\s\S]*?)<\/table>/gi, '<div class="mcmp_table_wrap"><table$1</table></div>');
    el.innerHTML = html;
  } catch {
    el.textContent = mdText;
  }
}

async function translateWithActiveEnv(text, fallbackProfileId, signal) {
  const b = extension_settings?.glm_fast_translator;
  const profiles = getProfileOptions();
  const useBeignet = Boolean(b && b.enabled !== false);
  const trProfileId =
    useBeignet && b.profileId && profiles.some((p) => p.id === b.profileId)
      ? b.profileId
      : fallbackProfileId;

  let sys =
    "You are an expert literary translator translating English roleplay text into natural, vivid Korean prose and colloquial dialogue. Output ONLY the Korean translation.";

  if (useBeignet) {
    if (b.useCustomPrompt && b.customPrompt?.trim()) {
      sys = b.customPrompt.trim();
    } else {
      const rules = [
        "You are an expert Korean literary translator for character roleplay. Translate into natural, immersive Korean novel prose and natural spoken dialogue. Output ONLY the translated text.",
      ];
      if (b.glmFilter) {
        rules.push("Avoid stiff literal translationese, overly cheesy/purple metaphors, and remove em-dashes (—) in Korean narration.");
      }
      if (b.compressNarration) {
        rules.push("Tighten overly repetitive narration by ~20% while keeping all actions and emotions.");
      }
      if (b.glossary?.trim()) {
        rules.push(`Glossary:\n${b.glossary.trim()}`);
      }
      if (b.forbiddenWords?.trim()) {
        rules.push(`Avoid these words: ${b.forbiddenWords.trim()}`);
      }
      if (b.customRule?.trim()) {
        rules.push(`Additional style rule: ${b.customRule.trim()}`);
      }
      if (b.bilingualDialogue) {
        const openB = b.bilingualBracket === "round" ? "(" : "[";
        const closeB = b.bilingualBracket === "round" ? ")" : "]";
        rules.push(
          b.bilingualOrder === "ko_first"
            ? `For quoted dialogue ("..."), output Korean first followed by English inside ${openB}...${closeB}.`
            : `For quoted dialogue ("..."), output English first followed by Korean inside ${openB}...${closeB}.`
        );
      }
      sys = rules.join("\n");
    }
  }

  return sendToProfile(
    trProfileId,
    [
      { role: "system", content: sys },
      { role: "user", content: text },
    ],
    { includePreset: false, maxTokens: 10240, temperature: 0.2, signal }
  );
}

function escapeHtml(str) {
  return String(str ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function shuffleArray(arr) {
  const copy = [...arr];
  for (let i = copy.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [copy[i], copy[j]] = [copy[j], copy[i]];
  }
  return copy;
}

async function openComparatorModal() {
  if (isModalOpen) return;
  const profiles = getProfileOptions();
  if (profiles.length < 2) {
    toastr.info("비교하려면 연결 프로필이 최소 2개 필요해요!");
    return;
  }

  isModalOpen = true;
  try {
    const s = getSettings();
    if (s.selectedProfileIds.length === 0) {
      s.selectedProfileIds = profiles.slice(0, Math.min(3, profiles.length)).map((p) => p.id);
      saveSettings();
    }

    const chid = Number(this_chid);
    const char = Number.isInteger(chid) && chid >= 0 ? characters[chid] : null;
    const targetLabel = char ? `현재 캐릭터: ${char.name}` : "자유 테스트 (선택된 캐릭터 없음)";

    const wrapper = document.createElement("div");
    wrapper.className = "mcmp_modal";
    wrapper.innerHTML = `
      <div class="mcmp_header">
        <div>
          <div class="mcmp_title">⚖️ 모델 비교기</div>
          <div style="font-size:12px; opacity:0.8;">${escapeHtml(targetLabel)}</div>
        </div>
        <div style="display:flex; align-items:center; gap:8px; flex-wrap:wrap; width:100%;">
          <span style="font-size:12px; opacity:0.85;">분석·번역:</span>
          <select id="mcmp_modal_analyzer" class="text_pole" style="flex:1 1 130px; min-width:0; margin:0;"></select>
          <button id="mcmp_fullscreen_btn" type="button" class="menu_button mcmp_mini_btn mcmp_primary_btn" title="창 크게 보기 / 원래 크기">⛶ 크게 보기</button>
        </div>
      </div>

      <div class="mcmp_box">
        <div class="mcmp_label">비교할 연결 프로필 고르기 (2~4개 추천)</div>
        <div id="mcmp_profile_chips" class="mcmp_profile_chips"></div>
        <textarea id="mcmp_custom_prompt" class="text_pole" style="width:100%; min-height:48px; box-sizing:border-box;" placeholder="(선택) 내 대사나 상황 지시 입력 — 비워두면 직전 턴에서 바로 이어서 답장을 받습니다. (예: 갑자기 정전이 된다)"></textarea>
        <div class="mcmp_controls">
          <label class="mcmp_row" style="gap:8px;">
            <input id="mcmp_blind_chk" type="checkbox" class="mcmp_switch" ${s.blindMode ? "checked" : ""} />
            <span class="mcmp_label">🙈 블라인드 모드</span>
          </label>
          <select id="mcmp_auto_report" class="text_pole" style="flex:1 1 170px; max-width:250px; margin:0;">
            <option value="none" ${s.autoReportMode === "none" ? "selected" : ""}>자동 리포트: 안 함 (답장만)</option>
            <option value="orig" ${s.autoReportMode === "orig" ? "selected" : ""}>자동 리포트: 🔬 원문만</option>
            <option value="tr" ${s.autoReportMode === "tr" ? "selected" : ""}>자동 리포트: 💎 번역만</option>
            <option value="dual" ${s.autoReportMode === "dual" ? "selected" : ""}>자동 리포트: ⚖️ 원문+번역 둘 다</option>
          </select>
          <div style="display:flex; gap:6px; flex-wrap:wrap;">
            <button id="mcmp_run_btn" type="button" class="menu_button mcmp_primary_btn">⚖️ 동시 비교 시작</button>
          </div>
        </div>
        <div style="font-size:11.5px; opacity:0.8;">⏳ 돌리는 중에 팝업을 닫고 채팅하셔도 뒤에서 계속 진행돼요! 완료되면 알림음+토스트를 띄워드리고, 결과는 비우기 전까지 자동 저장됩니다.</div>
      </div>

      <div id="mcmp_action_bar" class="mcmp_action_bar">
        <button id="mcmp_reveal_btn" type="button" class="menu_button">👀 모델 이름 공개</button>
        <button id="mcmp_toggle_ko_btn" type="button" class="menu_button" style="display:none;">🔤 원문/번역 전환</button>
        <button id="mcmp_analyze_btn" type="button" class="menu_button mcmp_primary_btn">🔬 원문만 비교</button>
        <button id="mcmp_tr_only_btn" type="button" class="menu_button mcmp_primary_btn">💎 번역만 비교</button>
        <button id="mcmp_dual_btn" type="button" class="menu_button mcmp_primary_btn">⚖️ 원문+번역 둘 다</button>
        <button id="mcmp_clear_all_btn" type="button" class="menu_button" title="저장된 비교 결과와 리포트 모두 비우기">🗑️ 비우기</button>
      </div>
      <div id="mcmp_report_hint" style="display:none; font-size:11.5px; opacity:0.8;">※ 각 리포트는 아래에 따로 쌓이므로, 읽는 도중에 다른 비교를 눌러도 사라지지 않아요.</div>

      <div id="mcmp_results_grid" class="mcmp_grid"></div>

      <details open id="mcmp_orig_box" class="mcmp_box" style="display:none;">
        <summary class="mcmp_label" style="cursor:pointer; display:flex; align-items:center; justify-content:space-between;">
          <span>🔬 원문 비교 리포트</span>
          <button type="button" class="menu_button mcmp_mini_btn mcmp_del_report_btn" data-rkey="orig" title="이 리포트 삭제">🗑️</button>
        </summary>
        <div id="mcmp_orig_out" class="mcmp_analysis_out" style="margin-top:8px;"></div>
      </details>

      <details open id="mcmp_tr_box" class="mcmp_box" style="display:none;">
        <summary class="mcmp_label" style="cursor:pointer; display:flex; align-items:center; justify-content:space-between;">
          <span>💎 번역만 비교 리포트</span>
          <button type="button" class="menu_button mcmp_mini_btn mcmp_del_report_btn" data-rkey="tr" title="이 리포트 삭제">🗑️</button>
        </summary>
        <div id="mcmp_tr_out" class="mcmp_analysis_out" style="margin-top:8px;"></div>
      </details>

      <details open id="mcmp_dual_box" class="mcmp_box" style="display:none;">
        <summary class="mcmp_label" style="cursor:pointer; display:flex; align-items:center; justify-content:space-between;">
          <span>⚖️ 원문+번역 2중 리포트</span>
          <button type="button" class="menu_button mcmp_mini_btn mcmp_del_report_btn" data-rkey="dual" title="이 리포트 삭제">🗑️</button>
        </summary>
        <div id="mcmp_dual_out" class="mcmp_analysis_out" style="margin-top:8px;"></div>
      </details>
    `;

    const fullscreenBtn = wrapper.querySelector("#mcmp_fullscreen_btn");
    fullscreenBtn.addEventListener("click", () => {
      const popupEl = wrapper.closest(".popup, dialog");
      if (!popupEl) return;
      const isFull = popupEl.classList.toggle("mcmp_fullscreen");
      fullscreenBtn.textContent = isFull ? "🗗 원래 크기" : "⛶ 크게 보기";
    });

    // Analyzer select sync
    const analyzerSel = wrapper.querySelector("#mcmp_modal_analyzer");
    populateAnalyzerSelect(analyzerSel);
    analyzerSel.addEventListener("change", () => {
      s.analyzerProfileId = analyzerSel.value;
      saveSettings();
      const drawerSel = document.getElementById("mcmp_analyzer_profile");
      if (drawerSel) drawerSel.value = s.analyzerProfileId;
    });

    // Profile chips
    const chipsBox = wrapper.querySelector("#mcmp_profile_chips");
    const renderChips = () => {
      chipsBox.innerHTML = "";
      for (const p of profiles) {
        const isSel = s.selectedProfileIds.includes(p.id);
        const chip = document.createElement("label");
        chip.className = `mcmp_pchip ${isSel ? "selected" : ""}`;
        chip.innerHTML = `<input type="checkbox" ${isSel ? "checked" : ""} style="margin:0;" /> <span>${escapeHtml(p.name)}</span>`;
        const cb = chip.querySelector("input");
        cb.addEventListener("change", () => {
          if (cb.checked) {
            if (!s.selectedProfileIds.includes(p.id)) s.selectedProfileIds.push(p.id);
          } else {
            s.selectedProfileIds = s.selectedProfileIds.filter((id) => id !== p.id);
          }
          saveSettings();
          chip.classList.toggle("selected", cb.checked);
        });
        chipsBox.appendChild(chip);
      }
    };
    renderChips();

    const autoReportSel = wrapper.querySelector("#mcmp_auto_report");
    autoReportSel.value = s.autoReportMode || "none";
    autoReportSel.addEventListener("change", () => {
      s.autoReportMode = autoReportSel.value;
      saveSettings();
    });

    const blindChk = wrapper.querySelector("#mcmp_blind_chk");
    blindChk.addEventListener("change", () => {
      s.blindMode = blindChk.checked;
      saveSettings();
      if (!s.blindMode && mcmpState.candidates.length > 0) {
        mcmpState.isRevealed = true;
        updateCardTitles();
      }
    });

    const runBtn = wrapper.querySelector("#mcmp_run_btn");
    const customInput = wrapper.querySelector("#mcmp_custom_prompt");
    const actionBar = wrapper.querySelector("#mcmp_action_bar");
    const reportHint = wrapper.querySelector("#mcmp_report_hint");
    const revealBtn = wrapper.querySelector("#mcmp_reveal_btn");
    const toggleKoBtn = wrapper.querySelector("#mcmp_toggle_ko_btn");
    const analyzeBtn = wrapper.querySelector("#mcmp_analyze_btn");
    const trOnlyBtn = wrapper.querySelector("#mcmp_tr_only_btn");
    const dualBtn = wrapper.querySelector("#mcmp_dual_btn");
    const grid = wrapper.querySelector("#mcmp_results_grid");
    const origBox = wrapper.querySelector("#mcmp_orig_box");
    const origOut = wrapper.querySelector("#mcmp_orig_out");
    const trBox = wrapper.querySelector("#mcmp_tr_box");
    const trOut = wrapper.querySelector("#mcmp_tr_out");
    const dualBox = wrapper.querySelector("#mcmp_dual_box");
    const dualOut = wrapper.querySelector("#mcmp_dual_out");

    const updateCardTitles = () => {
      if (!liveCompUI) return;
      mcmpState.candidates.forEach((cand, idx) => {
        const card = liveCompUI.cards[idx];
        const titleEl = card?.querySelector(".mcmp_cand_title");
        if (titleEl) {
          titleEl.textContent = mcmpState.isRevealed
            ? `${cand.label} · ${cand.profileName}`
            : cand.label;
        }
      });
      revealBtn.style.display = mcmpState.isRevealed ? "none" : "inline-flex";
    };

    const syncCardBodies = () => {
      if (!liveCompUI) return;
      mcmpState.candidates.forEach((cand, idx) => {
        if (!cand.text || cand.error) return;
        const card = liveCompUI.cards[idx];
        const bodyEl = card?.querySelector(".mcmp_result_body");
        if (bodyEl) {
          bodyEl.textContent = mcmpState.showingTranslatedCards && cand.koText ? cand.koText : cand.text;
        }
      });
      toggleKoBtn.textContent = mcmpState.showingTranslatedCards ? "🔤 원문 보기" : "💎 번역본 보기";
    };

    revealBtn.addEventListener("click", () => {
      mcmpState.isRevealed = true;
      updateCardTitles();
      for (const key of ["orig", "tr", "dual"]) {
        const rState = mcmpState.reports[key];
        const rUI = liveCompUI?.reports[key];
        if (rState.text && rUI?.out) {
          let updated = rState.text;
          mcmpState.candidates.forEach((c) => {
            const escLabel = c.label.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
            updated = updated.replace(new RegExp(`\\b${escLabel}(?!\\s*\\()`, "g"), `${c.label} (${c.profileName})`);
          });
          rState.text = updated;
          renderReportHtml(rUI.out, updated);
        }
      }
      saveCompState();
    });

    toggleKoBtn.addEventListener("click", () => {
      mcmpState.showingTranslatedCards = !mcmpState.showingTranslatedCards;
      syncCardBodies();
      saveCompState();
    });

    const createCardElement = (cand, idx) => {
      const card = document.createElement("div");
      card.className = "mcmp_result_card";
      const badgeText = cand.error
        ? "실패"
        : cand.done
        ? `${cand.elapsed}초 · ${cand.text.length.toLocaleString()}자`
        : "생성 중...";
      const bodyText = cand.error
        ? `⚠️ 오류: ${cand.error}`
        : cand.text
        ? mcmpState.showingTranslatedCards && cand.koText
          ? cand.koText
          : cand.text
        : "⏳ 응답을 기다리고 있어요...";

      card.innerHTML = `
        <div class="mcmp_result_head">
          <span class="mcmp_label mcmp_cand_title">${escapeHtml(mcmpState.isRevealed ? `${cand.label} · ${cand.profileName}` : cand.label)}</span>
          <div style="display:flex; align-items:center; gap:5px;">
            <span class="mcmp_badge mcmp_time_badge">${escapeHtml(badgeText)}</span>
            <button type="button" class="menu_button mcmp_mini_btn mcmp_cand_del" title="이 후보 카드 삭제">✕</button>
          </div>
        </div>
        <div class="mcmp_result_body">${escapeHtml(bodyText)}</div>
        <div style="display:flex; justify-content:flex-end;">
          <button type="button" class="menu_button mcmp_mini_btn mcmp_primary_btn mcmp_cand_adopt" ${cand.done && !cand.error ? "" : "disabled"}>✅ 이 답장 채택</button>
        </div>
      `;

      card.querySelector(".mcmp_cand_del").addEventListener("click", () => {
        const curIdx = mcmpState.candidates.indexOf(cand);
        if (curIdx !== -1) {
          mcmpState.candidates.splice(curIdx, 1);
          saveCompState();
          card.remove();
          if (mcmpState.candidates.length === 0) {
            actionBar.style.display = "none";
            reportHint.style.display = "none";
          }
        }
      });

      card.querySelector(".mcmp_cand_adopt").addEventListener("click", async () => {
        const validTexts = mcmpState.candidates.filter((c) => c.text && !c.error).map((c) => c.text);
        const chosenPos = validTexts.indexOf(cand.text);
        if (chosenPos === -1 || !Array.isArray(chat)) return;

        if (!mcmpState.usedCustomPrompt && chat.length > 0 && !chat[chat.length - 1]?.is_user) {
          const lastMsg = chat[chat.length - 1];
          const existing = Array.isArray(lastMsg.swipes) && lastMsg.swipes.length > 0
            ? lastMsg.swipes
            : lastMsg.mes
            ? [lastMsg.mes]
            : [];
          const merged = [...existing];
          for (const t of validTexts) {
            if (!merged.includes(t)) merged.push(t);
          }
          lastMsg.swipes = merged;
          lastMsg.swipe_id = merged.indexOf(cand.text);
          lastMsg.mes = cand.text;
        } else {
          if (mcmpState.usedCustomPrompt) {
            chat.push({
              name: name1 || "User",
              is_user: true,
              is_system: false,
              send_date: Date.now(),
              mes: mcmpState.usedCustomPrompt,
            });
          }
          chat.push({
            name: char?.name || name2 || "Character",
            is_user: false,
            is_system: false,
            send_date: Date.now(),
            mes: cand.text,
            swipes: validTexts,
            swipe_id: chosenPos,
          });
        }
        await saveChatConditional();
        await reloadCurrentChat();
        mcmpState.isRevealed = true;
        updateCardTitles();
        toastr.success(`${cand.label} (${cand.profileName}) 답장을 채택했어요! 다른 후보들도 스와이프에 같이 담아뒀어요.`);
      });

      return card;
    };

    liveCompUI = {
      cards: [],
      runBtn,
      actionBar,
      reportHint,
      toggleKoBtn,
      updateCardTitles,
      syncCardBodies,
      reports: {
        orig: { btn: analyzeBtn, box: origBox, out: origOut },
        tr: { btn: trOnlyBtn, box: trBox, out: trOut },
        dual: { btn: dualBtn, box: dualBox, out: dualOut },
      },
    };

    wrapper.querySelectorAll(".mcmp_del_report_btn").forEach((btn) => {
      btn.addEventListener("click", (e) => {
        e.preventDefault();
        e.stopPropagation();
        const key = btn.dataset.rkey;
        if (!key || !mcmpState.reports[key]) return;
        mcmpState.reports[key].text = "";
        saveCompState();
        liveCompUI.reports[key].box.style.display = "none";
        liveCompUI.reports[key].out.innerHTML = "";
      });
    });

    wrapper.querySelector("#mcmp_clear_all_btn").addEventListener("click", () => {
      mcmpState.candidates = [];
      mcmpState.showingTranslatedCards = false;
      mcmpState.reports = {
        orig: { text: "", running: false },
        tr: { text: "", running: false },
        dual: { text: "", running: false },
      };
      saveCompState();
      grid.innerHTML = "";
      liveCompUI.cards = [];
      actionBar.style.display = "none";
      reportHint.style.display = "none";
      toggleKoBtn.style.display = "none";
      for (const k of ["orig", "tr", "dual"]) {
        liveCompUI.reports[k].box.style.display = "none";
        liveCompUI.reports[k].out.innerHTML = "";
      }
      toastr.info("저장된 비교 결과를 모두 비웠어요!");
    });

    if (mcmpState.customPrompt) customInput.value = mcmpState.customPrompt;
    customInput.addEventListener("input", () => {
      mcmpState.customPrompt = customInput.value;
      saveCompState();
    });

    if (mcmpState.candidates.length > 0) {
      mcmpState.candidates.forEach((cand, idx) => {
        const card = createCardElement(cand, idx);
        liveCompUI.cards.push(card);
        grid.appendChild(card);
      });
      if (!mcmpState.runningGen) {
        actionBar.style.display = "flex";
        reportHint.style.display = "block";
        if (mcmpState.candidates.some((c) => c.koText)) {
          toggleKoBtn.style.display = "inline-flex";
        }
        updateCardTitles();
        syncCardBodies();
      } else {
        runBtn.textContent = "⏹️ 중지";
      }
    }

    const reportLabels = {
      orig: "🔬 원문만 비교",
      tr: "💎 번역만 비교",
      dual: "⚖️ 원문+번역 둘 다",
    };

    for (const key of ["orig", "tr", "dual"]) {
      const rState = mcmpState.reports[key];
      const rUI = liveCompUI.reports[key];
      if (rState.text || rState.running) {
        rUI.box.style.display = "block";
        rUI.box.open = true;
        if (rState.text) renderReportHtml(rUI.out, rState.text);
        if (rState.running) rUI.btn.textContent = "⏹️ 중지";
      }
    }

    // mode: "orig" | "tr" | "dual"
    const runAnalysisReport = async (mode) => {
      const rState = mcmpState.reports[mode];
      if (rState.running) {
        rState.abort?.abort();
        return;
      }

      const valid = mcmpState.candidates.filter((c) => c.text && !c.error);
      if (valid.length < 2) {
        toastr.info("비교 분석할 정상 응답이 최소 2개 필요해요.");
        return;
      }

      const ac = new AbortController();
      rState.abort = ac;
      const needTr = mode === "tr" || mode === "dual";
      rState.running = true;
      rState.text = "";

      if (liveCompUI?.reports[mode]) {
        liveCompUI.reports[mode].btn.textContent = "⏹️ 중지";
        liveCompUI.reports[mode].box.style.display = "block";
        liveCompUI.reports[mode].box.open = true;
      }

      const analyzerId = resolveAnalyzerProfileId();
      const isBlindActive = !mcmpState.isRevealed;
      const labelForPrompt = (c) => (isBlindActive ? c.label : c.profileName);
      const nameRule = isBlindActive
        ? "모든 후보를 반드시 후보 A, 후보 B... 로만 표기하세요."
        : `표 헤더와 본문 인용구 모두 반드시 전달된 실제 모델 이름(${valid.map((c) => labelForPrompt(c)).join(", ")}) 그대로 표기하세요. 임의로 '후보 A/B'로 바꾸지 마세요.`;

      try {
        if (needTr) {
          rState.text = "💎 현재 번역 환경으로 각 후보를 한국어로 번역하고 있어요...";
          if (liveCompUI?.reports[mode]) {
            liveCompUI.reports[mode].out.innerHTML = rState.text;
          }
          await Promise.all(
            valid.map(async (c) => {
              if (!c.koText) {
                c.koText = await translateWithActiveEnv(c.text, analyzerId, ac.signal);
              }
            })
          );
          mcmpState.showingTranslatedCards = true;
          if (liveCompUI) {
            liveCompUI.toggleKoBtn.style.display = "inline-flex";
            liveCompUI.syncCardBodies();
          }
        }

        const waitMsg =
          mode === "dual"
            ? "⚖️ 원문 문체 + 번역본 한글 맛까지 2중 비교 리포트를 작성하고 있어요..."
            : mode === "tr"
            ? "💎 번역된 한글 문장·대사 맛을 비교 리포트로 작성하고 있어요..."
            : "🔬 원문 대사·문체·표현을 뜯어서 비교 리포트를 작성하고 있어요...";
        rState.text = waitMsg;
        if (liveCompUI?.reports[mode]) {
          liveCompUI.reports[mode].out.innerHTML = waitMsg;
        }

        const headerCols = `| 항목 | ${valid.map((c) => labelForPrompt(c)).join(" | ")} |\n|---|${valid.map(() => "---").join("|")}|`;

        const formatRule = `중요: 모델별 인용구는 하나의 상자에 뭉치지 말고 반드시 모델마다 빈 줄을 띄워 각각 > 인용구로 분리하세요. 그리고 각 포인트의 비교 해설은 절대 줄글 문단으로 쓰지 말고, 반드시 모델별 불릿 리스트(- **모델명:** 핵심 차이 1~2줄) + **👉 한 줄 결론:** 형식으로 한눈에 딱 띄게 작성하세요!`;

        let sys = "";
        if (mode === "dual") {
          sys = `당신은 AI 롤플레이 문체 전문 비평가입니다. 여러 모델의 [영어 원문]과 [한국어 번역본]을 깊이 있게 비교해, 한눈에 쏙 들어오는 깔끔한 리포트를 작성하세요.
${formatRule}

반드시 아래 구조로 작성하세요 (${nameRule}):
## 📊 한눈에 비교표
${headerCols}
(행: 문체·깔 / 대사 찰짐 / 묘사 밀도 / 감정선 / 번역 후 읽기 맛 / 속도·분량 — 전달된 응답시간(초)과 글자수를 그대로 표기)

## 🎯 같은 장면 포인트별 1:1 비교 (핵심 3~4구간)
답장 흐름 속에서 서로 대응되는 같은 순간 3~4개를 뽑아(예: ① 도입/분위기, ② 핵심 대사 톤, ③ 감정·심리 묘사, ④ 엔딩 여운), 각 포인트마다 모델별로 따로 > 인용구(원문+번역)를 보여준 뒤, 아래에 반드시 모델별 불릿(- **모델명:** 핵심 차이 1~2줄)과 **👉 한 줄 결론:** 으로 끊어서 정리하세요.

## 💎 번역본 기준 한국어 읽기 맛 총평
모델별 불릿(- **모델명:** ...)으로 한국어 번역의 자연스러움과 장단점을 깔끔하게 정리하세요.

## 🏆 취향별 최종 추천
불릿 리스트로 상황·취향별 추천 모델을 한눈에 정리하세요.`;
        } else if (mode === "tr") {
          sys = `당신은 AI 롤플레이 문체 전문 비평가입니다. 여러 모델의 [한국어 번역본]을 기준으로 읽기 맛·대사·감정선을 한눈에 들어오게 비교해 주세요.
${formatRule}

반드시 아래 구조로 작성하세요 (${nameRule}):
## 📊 한눈에 비교표
${headerCols}
(행: 한글 문체·깔 / 대사 자연스러움 / 묘사 가독성 / 감정 전달력 / 속도·분량 — 전달된 응답시간(초)과 글자수를 그대로 표기)

## 🎯 같은 장면 포인트별 1:1 비교 (핵심 3~4구간)
답장 흐름에서 서로 대응되는 같은 순간 3~4개를 뽑아 모델별로 따로 > 인용구(한글 문장)를 보여준 뒤, 아래에 반드시 모델별 불릿(- **모델명:** 핵심 차이 1~2줄)과 **👉 한 줄 결론:** 으로 끊어서 정리하세요.

## 🏆 취향별 최종 추천
불릿 리스트로 취향별 추천 모델을 한눈에 정리하세요.`;
        } else {
          sys = `당신은 AI 롤플레이 문체 전문 비평가입니다. 여러 모델의 원문 답장을 한눈에 들어오게 비교해 주세요.
${formatRule}

반드시 아래 구조로 작성하세요 (${nameRule}):
## 📊 한눈에 비교표
${headerCols}
(행: 문체·깔 / 대사 찰짐 / 묘사 밀도 / 감정선 / 속도·분량 — 전달된 응답시간(초)과 글자수를 그대로 표기)

## 🎯 같은 장면 포인트별 1:1 비교 (핵심 3~4구간)
답장 흐름에서 서로 대응되는 같은 순간 3~4개를 뽑아 모델별로 따로 > 인용구(영어 문장)를 보여준 뒤, 아래에 반드시 모델별 불릿(- **모델명:** 핵심 차이 1~2줄)과 **👉 한 줄 결론:** 으로 끊어서 정리하세요.

## 🏆 취향별 최종 추천
불릿 리스트로 취향별 추천 모델을 한눈에 정리하세요.`;
        }

        const userPayload = valid
          .map((c) => {
            const header = `=== ${labelForPrompt(c)} (응답시간: ${c.elapsed}초, 글자수: ${c.text.length}자) ===`;
            if (mode === "dual" && c.koText) {
              return `${header}\n[원문]\n${c.text}\n\n[번역본]\n${c.koText}`;
            }
            if (mode === "tr" && c.koText) {
              return `${header}\n${c.koText}`;
            }
            return `${header}\n${c.text}`;
          })
          .join("\n\n");

        const finalReport = await sendToProfile(
          analyzerId,
          [
            { role: "system", content: sys },
            { role: "user", content: userPayload },
          ],
          {
            includePreset: false,
            maxTokens: 12288,
            temperature: 0.35,
            signal: ac.signal,
            onDelta: (full) => {
              rState.text = full;
              if (liveCompUI?.reports[mode]) {
                renderReportHtml(liveCompUI.reports[mode].out, full);
              }
            },
          }
        );
        rState.text = finalReport;
        saveCompState();
        const labelMap = { orig: "원문 비교 리포트", tr: "번역 비교 리포트", dual: "원문+번역 리포트" };
        notifyCompDone(labelMap[mode]);
      } catch (err) {
        rState.text = err?.name === "AbortError" ? "⏹️ 리포트 작성이 취소되었습니다." : `⚠️ 분석 오류: ${err.message}`;
        if (liveCompUI?.reports[mode]) {
          liveCompUI.reports[mode].out.textContent = rState.text;
        }
      } finally {
        rState.running = false;
        rState.abort = null;
        if (liveCompUI?.reports[mode]) {
          liveCompUI.reports[mode].btn.textContent = reportLabels[mode];
        }
      }
    };

    analyzeBtn.addEventListener("click", () => runAnalysisReport("orig"));
    trOnlyBtn.addEventListener("click", () => runAnalysisReport("tr"));
    dualBtn.addEventListener("click", () => runAnalysisReport("dual"));

    runBtn.addEventListener("click", async () => {
      if (mcmpState.runningGen) {
        mcmpState.genAbort?.abort();
        return;
      }

      const chosenIds = s.selectedProfileIds.filter((id) => profiles.some((p) => p.id === id));
      if (chosenIds.length < 2) {
        toastr.info("비교할 프로필을 2개 이상 선택해 주세요!");
        return;
      }

      const ac = new AbortController();
      mcmpState.genAbort = ac;
      mcmpState.runningGen = true;
      mcmpState.showingTranslatedCards = false;
      mcmpState.reports = {
        orig: { text: "", running: false },
        tr: { text: "", running: false },
        dual: { text: "", running: false },
      };

      runBtn.textContent = "⏹️ 중지";
      origBox.style.display = "none";
      origOut.innerHTML = "";
      trBox.style.display = "none";
      trOut.innerHTML = "";
      dualBox.style.display = "none";
      dualOut.innerHTML = "";
      actionBar.style.display = "none";
      reportHint.style.display = "none";
      toggleKoBtn.style.display = "none";
      grid.innerHTML = "";
      liveCompUI.cards = [];

      mcmpState.usedCustomPrompt = customInput.value.trim();
      const messages = buildComparisonMessages(customInput.value);
      const chosenProfiles = chosenIds.map((id) => profiles.find((p) => p.id === id));
      const orderedProfiles = s.blindMode ? shuffleArray(chosenProfiles) : chosenProfiles;
      mcmpState.isRevealed = !s.blindMode;

      const letters = ["A", "B", "C", "D", "E", "F"];
      mcmpState.candidates = orderedProfiles.map((p, idx) => {
        const cand = {
          label: `후보 ${letters[idx] || idx + 1}`,
          profileId: p.id,
          profileName: p.name,
          text: "",
          koText: "",
          elapsed: "0.0",
          error: null,
          done: false,
        };
        const card = createCardElement(cand, idx);
        liveCompUI.cards.push(card);
        grid.appendChild(card);
        return cand;
      });

      await Promise.all(
        mcmpState.candidates.map(async (cand, idx) => {
          const t0 = performance.now();
          try {
            const out = await sendToProfile(cand.profileId, messages, {
              includePreset: true,
              maxTokens: 8192,
              signal: ac.signal,
              onDelta: (partial) => {
                cand.text = partial;
                const card = liveCompUI?.cards[idx];
                const bodyEl = card?.querySelector(".mcmp_result_body");
                if (bodyEl) bodyEl.textContent = partial;
              },
            });
            cand.text = out;
            cand.elapsed = ((performance.now() - t0) / 1000).toFixed(1);
            cand.done = true;
            const card = liveCompUI?.cards[idx];
            if (card) {
              card.querySelector(".mcmp_result_body").textContent = out;
              card.querySelector(".mcmp_time_badge").textContent = `${cand.elapsed}초 · ${out.length.toLocaleString()}자`;
              card.querySelector(".mcmp_cand_adopt").disabled = false;
            }
          } catch (err) {
            const isAbort = err?.name === "AbortError" || ac.signal.aborted;
            cand.error = isAbort ? "취소됨" : err.message;
            cand.elapsed = ((performance.now() - t0) / 1000).toFixed(1);
            cand.done = true;
            const card = liveCompUI?.cards[idx];
            if (card) {
              card.querySelector(".mcmp_time_badge").textContent = isAbort ? "취소됨" : "실패";
              card.querySelector(".mcmp_result_body").textContent = isAbort ? "⏹️ 취소되었습니다." : `⚠️ 오류: ${err.message}`;
            }
          }
        })
      );

      mcmpState.runningGen = false;
      mcmpState.genAbort = null;
      saveCompState();
      if (liveCompUI) {
        liveCompUI.actionBar.style.display = "flex";
        liveCompUI.reportHint.style.display = "block";
        liveCompUI.updateCardTitles();
        liveCompUI.runBtn.textContent = "⚖️ 동시 비교 시작";
      }

      if (ac.signal.aborted) return;

      const validCount = mcmpState.candidates.filter((c) => c.text && !c.error).length;
      if (s.autoReportMode && s.autoReportMode !== "none" && validCount >= 2) {
        await runAnalysisReport(s.autoReportMode);
      } else {
        notifyCompDone("모델 동시 비교");
      }
    });

    await callGenericPopup(wrapper, POPUP_TYPE.TEXT, "", {
      wide: true,
      large: true,
      allowVerticalScrolling: true,
      okButton: "닫기",
    });
  } finally {
    liveCompUI = null;
    isModalOpen = false;
  }
}

async function selfUpdateExtension() {
  const folder = getExtensionFolderName();
  const btn = document.getElementById("mcmp_update_btn");
  if (btn) btn.disabled = true;
  try {
    const res = await fetch("/api/extensions/update", {
      method: "POST",
      headers: getRequestHeaders(),
      body: JSON.stringify({ extensionName: folder, global: false }),
    });
    if (!res.ok) throw new Error(`업데이트 실패 (${res.status})`);
    const data = await res.json();
    if (data?.isUpToDate) {
      toastr.info("이미 최신 버전이에요!");
    } else {
      toastr.success("업데이트 완료! 새로고침하면 적용됩니다.");
    }
  } catch (err) {
    toastr.error(err.message);
  } finally {
    if (btn) btn.disabled = false;
  }
}

function syncWandMenu() {
  const s = getSettings();
  const container = document.getElementById("extensionsMenu");
  if (!container) return;

  const existing = document.getElementById("mcmp_wand_item");
  if (!s.showInWandMenu) {
    existing?.remove();
    return;
  }
  if (existing) return;

  const item = document.createElement("div");
  item.id = "mcmp_wand_item";
  item.className = "list-group-item flex-container flexGap5 interactable";
  item.tabIndex = 0;
  item.innerHTML = `
    <div class="extensionsMenuExtensionButton" style="width:1.25em; text-align:center;">⚖️</div>
    <span>모델 비교기</span>
  `;
  item.addEventListener("click", () => {
    document.getElementById("extensionsMenuButton")?.click();
    openComparatorModal();
  });
  container.appendChild(item);
}

jQuery(async () => {
  try {
    const folder = getExtensionFolderName();
    const html = await $.get(`/scripts/extensions/third-party/${folder}/settings.html`);
    $("#extensions_settings2").append(html);

    const s = getSettings();
    const wandChk = document.getElementById("mcmp_wand");
    const analyzerSel = document.getElementById("mcmp_analyzer_profile");
    const openBtn = document.getElementById("mcmp_open_btn");
    const updateBtn = document.getElementById("mcmp_update_btn");

    if (wandChk) {
      wandChk.checked = s.showInWandMenu;
      wandChk.addEventListener("change", () => {
        s.showInWandMenu = wandChk.checked;
        saveSettings();
        syncWandMenu();
      });
    }

    populateAnalyzerSelect(analyzerSel);
    analyzerSel?.addEventListener("change", () => {
      s.analyzerProfileId = analyzerSel.value;
      saveSettings();
    });

    openBtn?.addEventListener("click", openComparatorModal);
    updateBtn?.addEventListener("click", selfUpdateExtension);

    syncWandMenu();
    setTimeout(syncWandMenu, 1200);
  } catch (err) {
    console.error(`[${MODULE_NAME}] 초기화 오류:`, err);
  }
});
