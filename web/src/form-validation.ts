let initialized = false;
let errorCounter = 0;

type ValidatableControl = HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement;

function isValidatable(node: EventTarget | null): node is ValidatableControl {
  return (
    node instanceof HTMLInputElement ||
    node instanceof HTMLSelectElement ||
    node instanceof HTMLTextAreaElement
  );
}

function getAnchorElement(el: ValidatableControl): HTMLElement {
  const wrapper = el.closest(".password-field");
  return wrapper instanceof HTMLElement ? wrapper : el;
}

function getErrorMessage(el: ValidatableControl): string {
  const v = el.validity;
  if (v.customError && el.validationMessage) return el.validationMessage;
  if (v.valueMissing) {
    if (el instanceof HTMLInputElement) {
      if (el.type === "email") return "请填写邮箱地址";
      if (el.type === "password") return "请填写密码";
      if (el.type === "checkbox") return "请勾选此项";
    }
    if (el instanceof HTMLSelectElement) return "请选择一项";
    return "请填写此字段";
  }
  if (v.typeMismatch) {
    if (el instanceof HTMLInputElement && el.type === "email") return "请输入有效的邮箱地址";
    if (el instanceof HTMLInputElement && el.type === "url") return "请输入有效的网址";
    return "输入格式不正确";
  }
  if (v.tooShort && "minLength" in el && el.minLength > 0) {
    return `至少需要 ${el.minLength} 个字符`;
  }
  if (v.tooLong && "maxLength" in el && el.maxLength > 0) {
    return `最多输入 ${el.maxLength} 个字符`;
  }
  if (v.rangeUnderflow && "min" in el && el.min !== "") {
    return `不能小于 ${el.min}`;
  }
  if (v.rangeOverflow && "max" in el && el.max !== "") {
    return `不能大于 ${el.max}`;
  }
  if (v.stepMismatch) return "请输入有效的步进值";
  if (v.patternMismatch) return "输入格式不符合要求";
  if (v.badInput) return "请输入有效内容";
  return el.validationMessage || "请检查此字段";
}

function linkDescribedBy(el: ValidatableControl, errorId: string, shown: boolean): void {
  const ids = (el.getAttribute("aria-describedby") ?? "")
    .split(/\s+/)
    .filter((id) => id && id !== errorId);
  if (shown) ids.push(errorId);
  if (ids.length) el.setAttribute("aria-describedby", ids.join(" "));
  else el.removeAttribute("aria-describedby");
}

function getOrCreateErrorEl(el: ValidatableControl): HTMLElement {
  let errorId = el.dataset.inlineErrorId;
  if (errorId) {
    const existing = document.getElementById(errorId);
    if (existing) return existing;
  }
  errorId = `nx-field-err-${++errorCounter}`;
  el.dataset.inlineErrorId = errorId;

  const msg = document.createElement("span");
  msg.id = errorId;
  msg.className = "field-error";

  const icon = document.createElement("span");
  icon.className = "field-error-icon";
  icon.setAttribute("aria-hidden", "true");
  icon.textContent = "!";

  const text = document.createElement("span");
  text.className = "field-error-text";

  msg.append(icon, text);

  const anchor = getAnchorElement(el);
  anchor.insertAdjacentElement("afterend", msg);
  return msg;
}

export function initFormValidation(): void {
  if (initialized || typeof window === "undefined" || typeof document === "undefined") return;
  initialized = true;

  const announcer = document.createElement("div");
  announcer.setAttribute("aria-live", "polite");
  announcer.className = "visually-hidden";
  document.body.append(announcer);

  const flagged = new WeakSet<ValidatableControl>();
  const announced = new WeakSet<ValidatableControl>();
  let announceTimer: number | undefined;
  let announcedField: ValidatableControl | null = null;
  let focusPendingForm: HTMLFormElement | null = null;

  const announce = (el: ValidatableControl, message: string) => {
    window.clearTimeout(announceTimer);
    announcer.textContent = "";
    announcedField = el;
    announceTimer = window.setTimeout(() => {
      announcer.textContent = message;
    }, 450);
  };

  const renderFieldError = (el: ValidatableControl, forceInvalid = false, shouldAnnounce = false) => {
    if (el.disabled || el.type === "hidden") return;
    const isInvalid = forceInvalid ? !el.validity.valid : el.matches(":user-invalid");

    if (isInvalid) {
      const message = getErrorMessage(el);
      const errorEl = getOrCreateErrorEl(el);
      const textEl = errorEl.querySelector(".field-error-text");
      if (textEl) textEl.textContent = message;
      errorEl.hidden = false;

      el.setAttribute("aria-invalid", "true");
      linkDescribedBy(el, errorEl.id, true);
      flagged.add(el);

      if (shouldAnnounce && !announced.has(el)) {
        announce(el, message);
        announced.add(el);
      }
    } else if (flagged.has(el) || el.getAttribute("aria-invalid") === "true") {
      const errorId = el.dataset.inlineErrorId;
      if (errorId) {
        const errorEl = document.getElementById(errorId);
        if (errorEl) errorEl.hidden = true;
        linkDescribedBy(el, errorId, false);
      }
      el.setAttribute("aria-invalid", "false");
      flagged.delete(el);
      announced.delete(el);
      if (announcedField === el) {
        window.clearTimeout(announceTimer);
        announcer.textContent = "";
      }
    }
  };

  // Suppress native browser validation tooltip bubbles and show inline errors instead
  document.addEventListener(
    "invalid",
    (event) => {
      if (!isValidatable(event.target)) return;
      event.preventDefault();
      const el = event.target;
      announced.add(el);
      renderFieldError(el, true, false);

      // Focus the first invalid field in the form on failed submit
      const form = el.form;
      if (form && focusPendingForm !== form) {
        focusPendingForm = form;
        window.setTimeout(() => {
          const firstInvalid = form.querySelector<HTMLElement>("input:invalid, select:invalid, textarea:invalid");
          firstInvalid?.focus();
          if (focusPendingForm === form) focusPendingForm = null;
        }, 0);
      }
    },
    true,
  );

  document.addEventListener(
    "blur",
    (event) => {
      if (!isValidatable(event.target)) return;
      renderFieldError(event.target, false, true);
    },
    true,
  );

  document.addEventListener("input", (event) => {
    if (!isValidatable(event.target)) return;
    if (flagged.has(event.target) || event.target.getAttribute("aria-invalid") === "true") {
      renderFieldError(event.target, true, false);
    }
  });

  document.addEventListener(
    "change",
    (event) => {
      if (!isValidatable(event.target)) return;
      renderFieldError(event.target, false, true);
    },
    true,
  );

  document.addEventListener(
    "reset",
    (event) => {
      const form = event.target;
      if (!(form instanceof HTMLFormElement)) return;
      window.setTimeout(() => {
        for (const el of Array.from(form.elements)) {
          if (isValidatable(el)) renderFieldError(el, false, false);
        }
      });
    },
    true,
  );
}
