(() => {
  console.info("[CartMind] Extension script v1.1.3-compatible-image-fallback loaded");

  const SURFACE_CONTAINER_SELECTORS = {
    cart_drawer: [
      ".cart-drawer-header",
      "#main-nav",
      ".js-menu__context",
      "cart-drawer",
      "#CartDrawer",
      "[data-cart-drawer]",
      ".cart-drawer",
      ".drawer--cart",
    ],
    cart_page: ["main-cart-items", "#main-cart-items", "form[action='/cart']", "form[action='/cart/']", "[data-cart-items]"],
  };
  const CART_MUTATION_PATHS = ["/cart/add.js", "/cart/change.js", "/cart/update.js", "/cart/clear.js"];
  const instances = new Map();
  const TYPEWRITER_INTERVAL_MS = 14;
  let mountQueued = false;
  let fetchPatched = false;
  let xhrPatched = false;
  let observerStarted = false;
  let pollStarted = false;

  function normalizeAppBaseUrl(rawValue) {
    if (typeof rawValue !== "string") {
      return "";
    }

    const trimmed = rawValue.trim().replace(/\/$/, "");

    if (!trimmed) {
      return "";
    }

    try {
      const url = new URL(trimmed, window.location.origin);
      url.search = "";
      url.hash = "";
      url.pathname = url.pathname.replace(/\/+$/, "");
      url.pathname = url.pathname.replace(/\/api\/app-proxy$/i, "");
      return `${url.origin}${url.pathname}`;
    } catch {
      return trimmed.replace(/\/api\/app-proxy$/i, "");
    }
  }

  function normalizeBootstrapPath(rawValue) {
    if (typeof rawValue !== "string") {
      return "/apps/cartmind-chat/chat-bootstrap";
    }

    const trimmed = rawValue.trim();
    if (!trimmed) {
      return "/apps/cartmind-chat/chat-bootstrap";
    }

    const withoutLeadingSlashes = trimmed.replace(/^\/+/, "");
    return `/${withoutLeadingSlashes}`;
  }

  function normalizeAbsoluteUrl(rawValue) {
    if (typeof rawValue !== "string") {
      return "";
    }

    try {
      const url = new URL(rawValue.trim(), window.location.origin);
      if (!/^https?:$/i.test(url.protocol)) {
        return "";
      }

      if (url.pathname.indexOf("/apps/") === 0) {
        return `${url.pathname}${url.search || ""}`;
      }

      url.pathname = `/${url.pathname.replace(/^\/+/, "")}`;
      return url.toString();
    } catch {
      return "";
    }
  }

  function resolveBootstrapUrl(config) {
    const normalizedBootstrapUrl = normalizeAbsoluteUrl(config.bootstrapUrl);
    if (normalizedBootstrapUrl) {
      return normalizedBootstrapUrl;
    }

    const appBaseUrl = normalizeAppBaseUrl(config.appBaseUrl);
    const bootstrapPath = normalizeBootstrapPath(config.bootstrapPath || "/apps/cartmind-chat/chat-bootstrap");

    // Shopify app proxy endpoints should stay relative to the storefront origin.
    if (bootstrapPath.indexOf("/apps/") === 0) {
      return bootstrapPath;
    }

    if (appBaseUrl) {
      return `${appBaseUrl}${bootstrapPath}`;
    }

    return bootstrapPath;
  }

  function readConfig(element) {
    const configId = element.dataset.configId;

    if (!configId) {
      return null;
    }

    const configElement = document.getElementById(configId);

    if (!configElement || !configElement.textContent) {
      return null;
    }

    try {
      const parsed = JSON.parse(configElement.textContent);
      return {
        ...parsed,
        bootstrapUrl: resolveBootstrapUrl(parsed),
      };
    } catch {
      return null;
    }
  }

  function normalizeCartSnapshot(payload, fallback) {
    if (!payload || typeof payload !== "object" || !Array.isArray(payload.items)) {
      return fallback;
    }

    return {
      cartId: payload.token || fallback.cartId,
      currencyCode: payload.currency || fallback.currencyCode || "USD",
      subtotal: typeof payload.total_price === "number" ? String(payload.total_price / 100) : undefined,
      items: payload.items
        .map((item) => ({
          lineId: item && item.key ? String(item.key) : undefined,
          productId: item && item.product_id ? String(item.product_id) : "",
          productTitle: item && item.product_title ? String(item.product_title) : undefined,
          finalLinePrice: item && typeof item.final_line_price === "number" ? item.final_line_price / 100 : undefined,
          variantId: item && item.variant_id ? String(item.variant_id) : undefined,
          variantTitle: item && item.variant_title ? String(item.variant_title) : undefined,
          imageUrl: normalizeStorefrontImageUrl(item && (item.image || (item.featured_image && (item.featured_image.url || item.featured_image.src)))) || undefined,
          quantity: item && Number(item.quantity || 0) > 0 ? Number(item.quantity) : 1,
        }))
        .filter((item) => item.productId.length > 0),
    };
  }

  function buildCartFingerprint(cart) {
    return [
      cart && cart.cartId ? cart.cartId : "",
      cart && cart.currencyCode ? cart.currencyCode : "",
      cart && cart.subtotal !== undefined ? cart.subtotal : "",
      ...(cart && Array.isArray(cart.items)
        ? cart.items.map((item) => [item.lineId || "", item.productId || "", item.variantId || "", String(item.quantity || 0), String(item.finalLinePrice ?? "")].join("|"))
        : []),
    ].join("::");
  }

    function shouldRunProactiveAnalysis(config) {
      const features = config && config.features ? config.features : {};
      return features.showRecommendations !== false
        || features.showKitCompleteness !== false
        || features.showSizeWarnings !== false;
    }

    function buildProactivePrompt(config) {
      const features = config && config.features ? config.features : {};
      const checks = [];

      if (features.showKitCompleteness !== false) {
        checks.push("les articles manquants pour completer le kit");
      }

      if (features.showSizeWarnings !== false) {
        checks.push("les risques de taille ou de fit");
      }

      if (features.showRecommendations !== false) {
        checks.push("les recommandations utiles pour ce panier");
      }

      return checks.length > 0
        ? `Analyse proactive apres ajout au panier: verifie ${checks.join(", ")}. Reponds brievement et uniquement si une action utile existe.`
        : "Analyse proactive apres ajout au panier.";
    }

  function buildSessionStorageKey(config) {
    return `cartmind-chat:browser:${config.shop}:${config.surface}`;
  }

  function createSessionId() {
    return `cm-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
  }

  function getOrCreateSessionId(config, forceNew = false) {
    const storageKey = buildSessionStorageKey(config);

    try {
      const existing = window.sessionStorage.getItem(storageKey);
      if (existing && !forceNew) {
        return existing;
      }

      const next = createSessionId();
      window.sessionStorage.setItem(storageKey, next);
      return next;
    } catch {
      return createSessionId();
    }
  }

  function historyStorageKey(config) {
    return `cartmind-chat:history:v1:${config.shop}:${config.surface}`;
  }

  function readConversationHistory(config) {
    try {
      const stored = JSON.parse(window.localStorage.getItem(historyStorageKey(config)) || "{}");
      const cutoff = Date.now() - 30 * 24 * 60 * 60 * 1000;
      const conversations = (Array.isArray(stored.conversations) ? stored.conversations : [])
        .filter((entry) => entry && typeof entry.id === "string" && Number.isFinite(entry.updatedAt)
          && entry.updatedAt > cutoff && entry.updatedAt <= Date.now() && Array.isArray(entry.messages))
        .slice(0, 20)
        .map((entry) => ({
          id: entry.id,
          updatedAt: entry.updatedAt,
          draft: typeof entry.draft === "string" ? entry.draft.slice(0, 4000) : "",
          messages: entry.messages.filter((message) => message
            && (message.role === "user" || message.role === "assistant")
            && typeof message.content === "string")
            .slice(-100).map((message, index) => ({
              id: `restored-${index}`,
              role: message.role,
              content: message.content.slice(0, 12000),
            })),
        }));
      return { conversations, activeId: stored.activeId, minimized: stored.minimized === true };
    } catch {
      return { conversations: [], activeId: "", minimized: false };
    }
  }

  function saveConversationHistory(state) {
    const messages = state.messages.slice(-100).map((message) => ({
      role: message.role,
      content: (message._cartmindFullContent || message.content || "").slice(0, 12000),
    }));
    const previous = state.conversations.find((entry) => entry.id === state.conversationId);
    if (messages.some((message) => message.role === "user") || state.draft.trim()) {
      const changed = !previous || JSON.stringify(previous.messages.map(({ role, content }) => ({ role, content }))) !== JSON.stringify(messages)
        || previous.draft !== state.draft;
      const entry = {
        id: state.conversationId,
        updatedAt: changed ? Date.now() : previous.updatedAt,
        messages,
        draft: state.draft.slice(0, 4000),
      };
      state.conversations = [entry, ...state.conversations.filter((item) => item.id !== entry.id)]
        .sort((first, second) => second.updatedAt - first.updatedAt).slice(0, 20);
    }
    try {
      window.localStorage.setItem(historyStorageKey(state.config), JSON.stringify({
        conversations: state.conversations,
        activeId: state.conversationId,
        minimized: state.panelMinimized,
      }));
    } catch {
      state.historyStorageUnavailable = true;
    }
  }

  function conversationBusy(state) {
    return state.sending || Boolean(state.pendingActionId || state.pendingRecommendationKey);
  }

  function switchConversation(instance, conversation) {
    if (conversationBusy(instance.state)) {
      return;
    }
    saveConversationHistory(instance.state);
    const state = instance.state;
    const initial = createInitialState(state.config, false);
    Object.assign(state, {
      messages: conversation ? conversation.messages.map(({ role, content }, index) => ({ id: `restored-${index}`, role, content })) : initial.messages,
      conversationId: conversation ? conversation.id : createSessionId(),
      sessionId: initial.sessionId,
      sessionKey: "",
      streamToken: "",
      streamTokenExpiresAt: "",
      chatUrl: "",
      draft: conversation ? conversation.draft : "",
      error: "",
      statusMessage: "",
      actionStatusById: {},
      recommendationStatusByKey: {},
      actionPreviewById: {},
      kitPreviewUrl: "",
      historyOpen: false,
      panelOpen: true,
      panelMinimized: false,
    });
    render(instance);
    instance.mountNode.querySelector('textarea[name="message"]')?.focus();
  }

  function escapeHtml(value) {
    return String(value || "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&#39;");
  }

  function renderInlineText(value) {
    return escapeHtml(value).replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>");
  }

  function resolveDrawerMountAnchor(container) {
    if (!container) return { panel: null, anchor: null };

    // If the container IS the header, return it as the anchor
    if (container.classList.contains("cart-drawer-header") || container.matches(".cart-drawer-header")) {
      return { panel: container, anchor: container };
    }

    const panel = container.matches("#main-nav, .js-menu--right")
      ? container
      : container.querySelector("#main-nav") || container.closest("#main-nav") || container;

    const header = panel.querySelector(".cart-drawer-header") || container.querySelector(".cart-drawer-header");
    if (header) {
      return { panel, anchor: header };
    }

    return {
      panel,
      anchor:
        panel.querySelector(".actions-toolbar-checkout")
        || panel.querySelector(".items-in-cart")
        || panel.querySelector("form")
        || panel,
    };
  }

  function placeDiscoveredRoot(root, container, config) {
    if (config.surface !== "cart_drawer") {
      if (root.parentElement !== container) {
        container.insertAdjacentElement("beforeend", root);
      }
      return;
    }

    const { anchor } = resolveDrawerMountAnchor(container);
    if (!anchor) {
      console.warn("[CartMind] No anchor found in container. Appending to container directly.");
      if (root.parentElement !== container) {
        container.insertAdjacentElement("afterbegin", root);
      }
      return;
    }

    const headerDetail = anchor.querySelector(".header-detail");
    const subtotalElement = anchor.querySelector(".cart-subtotal");
    const titleElement = anchor.querySelector("h4");

    if (headerDetail && subtotalElement) {
      if (root.parentElement !== headerDetail || root.previousElementSibling !== subtotalElement) {
        subtotalElement.insertAdjacentElement("afterend", root);
      }
      console.log("[CartMind] Widget injected below subtotal in header-detail");
      return;
    }

    if (headerDetail && titleElement) {
      if (root.parentElement !== headerDetail || root.previousElementSibling !== titleElement) {
        titleElement.insertAdjacentElement("afterend", root);
      }
      console.log("[CartMind] Widget injected after H4 title in header-detail");
      return;
    }

    const target = headerDetail || anchor;
    if (root.parentElement !== target) {
      target.insertAdjacentElement("afterbegin", root);
    }
    console.log("[CartMind] Widget injected into fallback target");
  }

  function findSurfaceContainer(surface) {
    const selectors = SURFACE_CONTAINER_SELECTORS[surface] || [];
    console.log(`[CartMind] Searching for container among:`, selectors);

    for (let index = 0; index < selectors.length; index += 1) {
      const match = document.querySelector(selectors[index]);
      if (match) {
        console.log(`[CartMind] Found container match:`, selectors[index]);
        return match;
      }
    }

    return null;
  }

  function getOrCreateDiscoveredRoot(sourceElement, config) {
    if (sourceElement.dataset.cartmindAutodiscover !== "true") {
      return sourceElement;
    }

    const placementId = config.placementId || `${config.surface}:default`;
    const container = findSurfaceContainer(config.surface);

    if (!container) {
      return sourceElement;
    }

    let root = document.querySelector(`[data-cartmind-discovered-root="true"][data-cartmind-placement-id="${placementId}"]`);

    if (!root) {
      root = document.createElement("div");
      root.dataset.cartmindChatRoot = "true";
      root.dataset.cartmindDiscoveredRoot = "true";
      root.dataset.cartmindPlacementId = placementId;
      root.dataset.cartmindSurface = config.surface;
      root.dataset.configId = sourceElement.dataset.configId || "";
      root.className = "cartmind-chat-block cartmind-chat-block--discovered";
    }

    placeDiscoveredRoot(root, container, config);
    return root;
  }

  function isCartMutationUrl(url) {
    if (!url) {
      return false;
    }

    return CART_MUTATION_PATHS.some((path) => url === path || url.indexOf(path) >= 0 || url.endsWith(path));
  }

  function extractUrl(input) {
    if (typeof input === "string") {
      return input;
    }

    if (input instanceof URL) {
      return input.href;
    }

    if (input && typeof input.url === "string") {
      return input.url;
    }

    return "";
  }

  function buildThemeStyles() {
    return `
      :host {
        all: initial;
        display: inline-block !important;
        vertical-align: middle !important;
        width: auto !important;
        height: auto !important;
      }

      .cm-root {
        position: relative;
        color: #14213d;
        font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
        display: inline-block;
        margin: 2px 4px;
        line-height: normal;
        z-index: 10;
      }

      .cm-launcher {
        display: inline-flex;
        align-items: center;
        gap: 6px;
        padding: 5px 12px;
        border-radius: 99px;
        background: #14213d;
        color: #ffffff;
        font-size: 13px;
        font-weight: 700;
        border: 2px solid #ffffff;
        cursor: pointer;
        box-shadow: 0 4px 10px rgba(20, 33, 61, 0.25);
        transition: all 0.2s cubic-bezier(0.16, 1, 0.3, 1);
        white-space: nowrap;
        animation: cm-pulse 2s infinite linear;
      }

      @keyframes cm-pulse {
        0% { box-shadow: 0 0 0 0 rgba(20, 33, 61, 0.4); }
        70% { box-shadow: 0 0 0 10px rgba(20, 33, 61, 0); }
        100% { box-shadow: 0 0 0 0 rgba(20, 33, 61, 0); }
      }

      .cm-launcher:hover {
        background: #c97b2d;
        transform: scale(1.08);
        animation: none;
      }

      .cm-launcher__badge {
        background: #c97b2d;
        color: #ffffff;
        padding: 1px 5px;
        border-radius: 4px;
        font-size: 10px;
        font-weight: 800;
        text-transform: uppercase;
      }

      .cm-panel {
        position: fixed;
        top: 80px;
        right: 20px;
        width: 380px;
        height: 600px;
        max-width: calc(100vw - 40px);
        max-height: calc(100vh - 100px);
        z-index: 2147483647;
        border: none;
        border-radius: 24px;
        overflow: hidden;
        background: #ffffff;
        box-shadow: 0 20px 60px rgba(0, 0, 0, 0.25);
        display: flex;
        flex-direction: column;
      }

      .cm-panel--opening {
        animation: cm-fade-in 0.3s cubic-bezier(0.16, 1, 0.3, 1);
      }

      @keyframes cm-fade-in {
        from { transform: translateY(15px); opacity: 0; }
        to { transform: translateY(0); opacity: 1; }
      }

      .cm-panel[hidden] {
        display: none !important;
      }

      .cm-panel__header {
        padding: 20px 24px;
        background: #14213d;
        color: #ffffff;
        display: flex;
        align-items: center;
        justify-content: space-between;
        flex: none;
      }

      .cm-panel__title {
        margin: 0;
        font-size: 17px;
        font-weight: 700;
        color: #ffffff;
      }

      .cm-panel__meta {
        font-size: 12px;
        opacity: 0.8;
        margin-top: 2px;
      }

      .cm-icon-button {
        width: 32px;
        height: 32px;
        display: flex;
        align-items: center;
        justify-content: center;
        background: rgba(255, 255, 255, 0.12);
        border: none;
        border-radius: 99px;
        color: #ffffff;
        font-size: 20px;
        cursor: pointer;
        transition: background 0.2s;
      }

      .cm-icon-button:hover {
        background: rgba(255, 255, 255, 0.22);
      }

      .cm-panel__header > div:first-child { min-width: 0; overflow-wrap: anywhere; }
      .cm-panel__header { gap: 8px; padding: 16px; }
      .cm-panel__tools { display: flex; gap: 4px; flex: none; }
      .cm-icon-button { flex: none; }
      .cm-icon-button:disabled { opacity: 0.45; cursor: not-allowed; }
      button:focus-visible, textarea:focus-visible { outline: 2px solid #c97b2d; outline-offset: -2px; }
      .cm-history { overflow-y: auto; flex: 1; min-height: 0; padding: 16px; }
      .cm-history h2 { font-size: 16px; margin: 0 0 16px; }
      .cm-history__row { display: flex; gap: 8px; border-bottom: 1px solid #edf1f7; padding: 8px 0; }
      .cm-history__open { flex: 1; min-width: 0; text-align: left; border: 0; background: transparent; color: #14213d; cursor: pointer; padding: 8px; }
      .cm-history__open[aria-current="true"] { background: #f1f3f7; border-radius: 6px; }
      .cm-history__open strong { display: block; overflow-wrap: anywhere; font-size: 14px; }
      .cm-history__open time { display: block; font-size: 12px; margin-top: 6px; color: #4f5d75; }
      .cm-history .cm-icon-button { background: #f1f3f7; color: #14213d; }
      .cm-history__empty { color: #4f5d75; font-size: 14px; }
      .cm-history__notice { padding: 8px 16px; font-size: 12px; color: #8a341a; }

      .cm-panel__body {
        flex: 1;
        display: flex;
        flex-direction: column;
        min-height: 0;
        background: #ffffff;
      }

      .cm-cart-summary {
        background: #f7f9fc;
        padding: 8px 24px;
        font-size: 12px;
        color: #4f5d75;
        border-bottom: 1px solid #edf1f7;
        line-height: 1.4;
      }

      .cm-cart-summary__head {
        display: flex;
        align-items: center;
        gap: 8px;
        width: 100%;
        padding: 2px 0;
        border: 0;
        background: none;
        cursor: pointer;
        font: inherit;
        text-align: left;
      }

      .cm-cart-summary__list {
        margin-top: 8px !important;
      }

      .cm-cart-summary__list[hidden] {
        display: none;
      }

      .cm-cart-summary__chevron {
        margin-left: auto;
        font-size: 9px;
        color: #6b7c95;
      }

      .cm-cart-summary__title {
        font-size: 11px;
        font-weight: 800;
        letter-spacing: 0.04em;
        text-transform: uppercase;
        color: #14213d;
      }

      .cm-cart-summary__count {
        border-radius: 999px;
        background: #e3e9f3;
        color: #14213d;
        padding: 2px 8px;
        font-size: 11px;
        font-weight: 700;
      }

      .cm-cart-summary__list {
        list-style: none;
        margin: 0;
        padding: 0;
        display: grid;
        gap: 6px;
        max-height: 132px;
        overflow-y: auto;
        scrollbar-width: thin;
      }

      .cm-cart-summary__item {
        display: flex;
        align-items: center;
        gap: 10px;
        padding: 7px 10px;
        border: 1px solid #e3e7ef;
        border-radius: 10px;
        background: #ffffff;
      }

      .cm-cart-summary__name {
        flex: 1;
        min-width: 0;
        display: flex;
        flex-direction: column;
        gap: 1px;
      }

      .cm-cart-summary__product {
        font-size: 12px;
        font-weight: 700;
        color: #14213d;
        overflow: hidden;
        display: -webkit-box;
        -webkit-line-clamp: 2;
        -webkit-box-orient: vertical;
      }

      .cm-cart-summary__variant {
        font-size: 11px;
        color: #6b7c95;
        white-space: nowrap;
        overflow: hidden;
        text-overflow: ellipsis;
      }

      .cm-cart-summary__qty {
        flex: none;
        min-width: 32px;
        text-align: center;
        border-radius: 999px;
        background: #14213d;
        color: #ffffff;
        padding: 3px 8px;
        font-size: 12px;
        font-weight: 800;
        font-variant-numeric: tabular-nums;
      }

      .cm-messages {
        flex: 1;
        overflow-y: auto;
        padding: 24px;
        display: flex;
        flex-direction: column;
        gap: 16px;
      }

      .cm-message {
        max-width: 85%;
        padding: 12px 16px;
        border-radius: 18px;
        font-size: 14px;
        line-height: 1.5;
        position: relative;
        word-break: break-word;
      }

      .cm-message--wide {
        width: 85%;
      }

      .cm-message--assistant {
        align-self: flex-start;
        background: #f1f3f7;
        color: #1a2333;
        border-bottom-left-radius: 4px;
      }

      .cm-message--user {
        align-self: flex-end;
        background: #14213d;
        color: #ffffff;
        border-bottom-right-radius: 4px;
      }

      .cm-message__label {
        display: block;
        font-size: 10px;
        font-weight: 800;
        text-transform: uppercase;
        margin-bottom: 4px;
        opacity: 0.6;
      }

      .cm-message__content {
        white-space: pre-wrap;
      }

      .cm-message__content strong {
        font-weight: 800;
      }

      .cm-typing-cursor {
        display: inline-block;
        width: 7px;
        margin-left: 1px;
        color: #c97b2d;
        animation: cm-cursor-blink 0.9s steps(2, start) infinite;
      }

      @keyframes cm-cursor-blink {
        0%, 45% { opacity: 1; }
        46%, 100% { opacity: 0; }
      }

      .cm-guidance-list {
        display: grid;
        gap: 8px;
        margin-top: 10px;
      }

      .cm-guidance-card {
        border: 1px solid #e3e7ef;
        border-radius: 12px;
        background: #ffffff;
        padding: 10px 12px;
      }

      .cm-guidance-card strong {
        display: block;
        font-size: 12px;
        margin-bottom: 4px;
      }

      .cm-guidance-card p {
        margin: 0;
        font-size: 12px;
        color: #40516d;
      }

      .cm-recommendation-block {
        padding: 14px 12px 12px;
        box-shadow: 0 1px 3px rgba(20, 33, 61, 0.06);
      }

      .cm-recommendation-block__header {
        display: flex;
        align-items: flex-start;
        justify-content: space-between;
        gap: 10px;
        margin-bottom: 12px;
      }

      .cm-recommendation-block__heading strong {
        font-size: 13px;
        margin-bottom: 2px;
      }

      .cm-recommendation-block__heading p {
        line-height: 1.4;
      }

      .cm-recommendation-counter {
        flex: none;
        border-radius: 999px;
        background: #eef2f8;
        color: #40516d;
        padding: 3px 9px;
        font-size: 11px;
        font-weight: 700;
        font-variant-numeric: tabular-nums;
      }

      .cm-recommendation-slider-shell {
        position: relative;
        min-width: 0;
      }

      .cm-recommendation-slider-shell .cm-slider-nav {
        position: absolute;
        top: calc(50% - 24px);
        z-index: 2;
        width: 30px;
        height: 30px;
        box-shadow: 0 2px 8px rgba(20, 33, 61, 0.18);
      }

      .cm-recommendation-slider-shell .cm-slider-nav[data-action$="prev"] { left: 6px; }
      .cm-recommendation-slider-shell .cm-slider-nav[data-action$="next"] { right: 6px; }

      .cm-recommendation-slider-shell .cm-slider-nav:disabled {
        opacity: 0;
        pointer-events: none;
      }

      .cm-recommendation-dots {
        display: flex;
        justify-content: center;
        gap: 6px;
        margin-top: 10px;
      }

      .cm-recommendation-dot {
        width: 6px;
        height: 6px;
        border-radius: 999px;
        background: #d3dae6;
        transition: width 0.2s ease, background 0.2s ease;
      }

      .cm-recommendation-dot--active {
        width: 18px;
        background: #14213d;
      }

      .cm-size-summary {
        display: flex;
        gap: 10px;
        align-items: flex-start;
        padding: 12px;
        border-left: 3px solid #1f9d55;
      }

      .cm-size-summary--warning {
        border-left-color: #d97706;
        background: #fffaf0;
      }

      .cm-size-summary__icon {
        flex: none;
        width: 24px;
        height: 24px;
        border-radius: 999px;
        display: inline-flex;
        align-items: center;
        justify-content: center;
        background: #e6f6ec;
        color: #1f9d55;
        font-size: 13px;
        font-weight: 800;
      }

      .cm-size-summary--warning .cm-size-summary__icon {
        background: #fdebcf;
        color: #b45309;
      }

      .cm-size-summary__body {
        min-width: 0;
      }

      .cm-guidance-card .cm-size-summary__list {
        list-style: none;
        margin: 8px 0 0;
        padding: 0;
        display: grid;
        gap: 6px;
      }

      .cm-size-summary__list li {
        position: relative;
        padding-left: 14px;
        font-size: 12px;
        line-height: 1.45;
        color: #14213d;
      }

      .cm-size-summary__list li::before {
        content: "";
        position: absolute;
        left: 0;
        top: 6px;
        width: 5px;
        height: 5px;
        border-radius: 999px;
        background: #9aa8bf;
      }

      .cm-recommendation-slider,
      .cm-recommendation-grid {
        display: grid;
        gap: 12px;
      }

      .cm-recommendation-slider {
        grid-auto-flow: column;
        grid-auto-columns: 100%;
        overflow-x: auto;
        overscroll-behavior-x: contain;
        scroll-snap-type: x mandatory;
        scrollbar-width: none;
        min-width: 0;
      }

      .cm-recommendation-slider::-webkit-scrollbar {
        display: none;
      }

      .cm-recommendation-card {
        border: 1px solid #e3e7ef;
        border-radius: 12px;
        background: #ffffff;
        overflow: hidden;
        display: flex;
        flex-direction: column;
        min-height: 100%;
        scroll-snap-align: start;
      }

      .cm-recommendation-media {
        aspect-ratio: 16 / 11;
        background: #f7f9fc;
        border-bottom: 1px solid #edf1f7;
        display: flex;
        align-items: center;
        justify-content: center;
        overflow: hidden;
      }

      .cm-recommendation-media__img {
        display: block;
        width: 100%;
        height: 100%;
        object-fit: contain;
      }

      .cm-recommendation-media--empty {
        color: #94a3b8;
        font-size: 11px;
        font-weight: 700;
        text-transform: uppercase;
      }

      .cm-recommendation-card__body {
        padding: 10px;
        display: flex;
        flex-direction: column;
        gap: 6px;
        flex: 1;
      }

      .cm-recommendation-title {
        font-size: 13px;
        font-weight: 800;
        color: #14213d;
        line-height: 1.35;
        display: -webkit-box;
        -webkit-line-clamp: 2;
        -webkit-box-orient: vertical;
        overflow: hidden;
      }

      .cm-recommendation-card .cm-action-buttons {
        margin-top: auto;
        padding-top: 4px;
      }

      .cm-recommendation-card .cm-action-button {
        width: 100%;
        padding: 9px 12px;
        font-size: 12px;
      }

      .cm-recommendation-meta,
      .cm-recommendation-reason,
      .cm-recommendation-outcome,
      .cm-recommendation-status {
        font-size: 11px;
        line-height: 1.45;
        color: #40516d;
      }

      .cm-recommendation-meta {
        color: #6b7c95;
        font-weight: 700;
      }

      .cm-recommendation-status {
        color: #14213d;
        font-weight: 700;
      }

      .cm-reason-chips {
        display: flex;
        flex-wrap: wrap;
        align-items: center;
        gap: 6px;
        margin-top: 6px;
        margin-bottom: 6px;
      }

      .cm-reason-chips__label {
        font-size: 11px;
        color: #5b6c88;
        font-weight: 700;
      }

      .cm-reason-chip {
        display: inline-flex;
        align-items: center;
        border: 1px solid #c9d6e8;
        border-radius: 999px;
        background: #eef4fb;
        color: #20466e;
        padding: 2px 8px;
        font-size: 10px;
        font-weight: 700;
        text-transform: uppercase;
      }

      .cm-action-card {
        border: 1px solid #e3e7ef;
        border-radius: 12px;
        background: #ffffff;
        padding: 10px 12px;
        margin-top: 10px;
      }

      .cm-action-card strong {
        display: block;
        font-size: 12px;
        margin-bottom: 4px;
      }

      .cm-action-card p {
        margin: 6px 0 0;
        font-size: 12px;
        color: #40516d;
      }

      .cm-action-card__header {
        display: flex;
        align-items: center;
        gap: 8px;
        margin-bottom: 8px;
      }

      .cm-action-card__header strong {
        margin: 0;
        font-size: 13px;
      }

      .cm-action-card__icon {
        flex: none;
        width: 24px;
        height: 24px;
        border-radius: 8px;
        background: #eef2f8;
        color: #14213d;
        display: inline-flex;
        align-items: center;
        justify-content: center;
        font-size: 13px;
        font-weight: 800;
      }

      .cm-action-card p.cm-action-card__text {
        margin: 0 0 8px;
      }

      .cm-action-diff {
        display: grid;
        grid-template-columns: minmax(0, 1fr) auto minmax(0, 1fr);
        gap: 8px;
        align-items: center;
        padding: 10px;
        border-radius: 10px;
        background: #f7f9fc;
        border: 1px solid #edf1f7;
      }

      .cm-action-diff__label {
        display: block;
        margin-bottom: 4px;
        font-size: 10px;
        font-weight: 800;
        letter-spacing: 0.04em;
        text-transform: uppercase;
        color: #6b7c95;
      }

      .cm-action-diff__rows {
        list-style: none;
        margin: 0;
        padding: 0;
        display: grid;
        gap: 4px;
      }

      .cm-action-diff__rows li {
        font-size: 12px;
        line-height: 1.35;
        color: #40516d;
        overflow-wrap: anywhere;
      }

      .cm-action-diff__rows--before li {
        text-decoration: line-through;
        text-decoration-color: #b8c2d4;
      }

      .cm-action-diff__rows--after li {
        color: #14213d;
        font-weight: 700;
      }

      .cm-action-diff__arrow {
        color: #94a3b8;
        font-size: 16px;
      }

      @media (max-width: 360px) {
        .cm-action-diff {
          grid-template-columns: 1fr;
        }

        .cm-action-diff__arrow {
          transform: rotate(90deg);
          justify-self: center;
        }
      }

      .cm-action-badge {
        display: inline-flex;
        align-items: center;
        gap: 6px;
        margin-top: 10px;
        padding: 5px 10px;
        border-radius: 999px;
        font-size: 11px;
        font-weight: 700;
      }

      .cm-action-badge--success { background: #e6f6ec; color: #17794a; }
      .cm-action-badge--muted { background: #eef2f8; color: #5b6c88; }
      .cm-action-badge--error { background: #fff1f0; color: #cf1322; }

      .cm-action-card--executed { border-color: #bfe5cf; }
      .cm-action-card--declined,
      .cm-action-card--expired { opacity: 0.8; }

      .cm-action-card .cm-action-buttons .cm-action-button {
        flex: 1;
        padding: 9px 12px;
        font-size: 12px;
      }

      .cm-action-media {
        margin: 8px 0 6px;
        border-radius: 10px;
        background: #f7f9fc;
        border: 1px solid #edf1f7;
        overflow: hidden;
        text-align: center;
      }

      .cm-action-media__img {
        display: block;
        width: 100%;
        max-height: 180px;
        object-fit: contain;
      }

      .cm-action-preview {
        color: #5b6c88;
      }

      .cm-product-slider-shell {
        margin-top: 10px;
        min-width: 0;
        container-type: inline-size;
      }

      .cm-product-slider {
        display: flex;
        gap: 10px;
        overflow-x: auto;
        overscroll-behavior-x: contain;
        scroll-snap-type: x mandatory;
        scrollbar-width: none;
        -webkit-overflow-scrolling: touch;
        touch-action: pan-x pan-y;
        cursor: grab;
      }

      .cm-product-slider::-webkit-scrollbar {
        display: none;
      }

      .cm-product-slider--dragging {
        cursor: grabbing;
        scroll-snap-type: none;
        user-select: none;
      }

      .cm-product-slider--dragging .cm-product-tile {
        pointer-events: none;
      }

      .cm-product-tile {
        position: relative;
        display: flex;
        flex-direction: column;
        flex: 0 0 calc(50% - 5px);
        min-width: 0;
        scroll-snap-align: start;
      }

      .cm-product-slider--single .cm-product-tile {
        flex-basis: calc(50% - 5px);
      }

      .cm-product-slider__viewport {
        position: relative;
      }

      .cm-product-slider__arrow {
        position: absolute;
        z-index: 2;
        /* vertical middle of the square product image: half of a tile's width */
        top: 60px;
        top: calc(25cqw - 2.5px - 16px);
        width: 32px;
        height: 32px;
        background: rgba(255, 255, 255, 0.92);
        box-shadow: 0 2px 8px rgba(20, 33, 61, 0.25);
        transition: opacity 0.2s, background 0.2s;
      }

      .cm-product-slider__arrow--prev {
        left: 4px;
      }

      .cm-product-slider__arrow--next {
        right: 4px;
      }

      .cm-product-slider__arrow:disabled {
        opacity: 0;
        pointer-events: none;
      }

      .cm-product-slider__dots {
        display: flex;
        justify-content: center;
        gap: 6px;
        margin-top: 10px;
      }

      .cm-product-slider__dot {
        width: 6px;
        height: 6px;
        border-radius: 99px;
        background: #cdd3de;
        transition: width 0.2s, background 0.2s;
      }

      .cm-product-slider__dot--active {
        width: 16px;
        background: #14213d;
      }

      .cm-product-tile__media {
        position: relative;
        aspect-ratio: 1 / 1;
        background: #eceff4;
        overflow: hidden;
      }

      .cm-product-tile__img {
        display: block;
        width: 100%;
        height: 100%;
        object-fit: cover;
      }

      .cm-product-tile__add {
        position: absolute;
        right: 6px;
        bottom: 6px;
        width: 34px;
        height: 34px;
        display: flex;
        align-items: center;
        justify-content: center;
        border: none;
        border-radius: 0;
        background: rgba(60, 64, 72, 0.82);
        color: #ffffff;
        font-size: 24px;
        font-weight: 300;
        line-height: 1;
        cursor: pointer;
        transition: background 0.2s;
      }

      .cm-product-tile__add:hover:not(:disabled) {
        background: #14213d;
      }

      .cm-product-tile__add:disabled {
        opacity: 0.6;
        cursor: not-allowed;
      }

      .cm-product-tile__dismiss {
      display:none;
        position: absolute;
        top: 6px;
        right: 6px;
        width: 24px;
        height: 24px;
        border: none;
        border-radius: 99px;
        background: rgba(255, 255, 255, 0.85);
        color: #14213d;
        font-size: 14px;
        line-height: 1;
        cursor: pointer;
      }

      .cm-product-tile__discount {
        margin: 8px 0 0;
        font-size: 12px;
        font-weight: 700;
        color: #d9534f;
      }

      .cm-product-tile__brand {
        margin: 2px 0 0;
        font-size: 14px;
        font-weight: 800;
        line-height: 1.25;
        color: #111827;
        overflow-wrap: anywhere;
      }

      .cm-product-tile__subtitle {
        margin: 2px 0 0;
        font-size: 12px;
        line-height: 1.3;
        color: #8a919c;
        overflow-wrap: anywhere;
      }

      .cm-product-tile__prices {
        margin: 6px 0 0;
        font-size: 13px;
        font-weight: 700;
        color: #111827;
      }

      .cm-product-tile__prices--sale {
        color: #d9534f;
      }

      .cm-product-tile__was {
        margin-right: 6px;
        color: #111827;
        text-decoration: line-through;
      }

      .cm-product-tile__status {
        margin: 6px 0 0;
        font-size: 11px;
        font-weight: 600;
        color: #14213d;
      }

      .cm-kit-preview {
        margin: 8px 0 4px;
        border-radius: 10px;
        overflow: hidden;
        background: #f7f9fc;
        text-align: center;
      }

      .cm-kit-preview--loading {
        padding: 10px 12px;
        font-size: 11px;
        color: #94a3b8;
        font-style: italic;
      }

      .cm-kit-preview__img {
        max-width: 100%;
        max-height: 180px;
        object-fit: contain;
        display: block;
        margin: 0 auto;
      }

      .cm-kit-preview--pair {
        display: flex;
        align-items: center;
        justify-content: center;
        gap: 6px;
        padding: 6px;
      }

      .cm-kit-preview--pair .cm-kit-preview__img {
        max-width: 44%;
        max-height: 120px;
      }

      .cm-kit-preview__arrow {
        font-size: 18px;
        color: #94a3b8;
        flex: none;
      }

      .cm-action-status {
        color: #14213d;
        font-weight: 600;
      }

      .cm-action-buttons {
        display: flex;
        gap: 8px;
        margin-top: 10px;
      }

      .cm-compatible-slider-shell {
        display: grid;
        grid-template-columns: 32px minmax(0, 1fr) 32px;
        gap: 8px;
        align-items: center;
      }

      .cm-compatible-slider {
        display: grid;
        grid-auto-flow: column;
        grid-auto-columns: minmax(220px, 82%);
        gap: 12px;
        overflow-x: auto;
        overscroll-behavior-x: contain;
        scroll-snap-type: x mandatory;
        scrollbar-width: none;
        padding: 2px;
        min-width: 263px;
      }

      .cm-compatible-slider::-webkit-scrollbar {
        display: none;
      }

      .cm-compatible-slider .cm-action-card {
        scroll-snap-align: start;
        height: 100%;
      }

      .cm-slider-nav {
        width: 32px;
        height: 32px;
        border: 1px solid #d8dde6;
        border-radius: 999px;
        background: #ffffff;
        color: #14213d;
        cursor: pointer;
        font-size: 20px;
        line-height: 1;
        display: inline-flex;
        align-items: center;
        justify-content: center;
      }

      .cm-slider-nav:hover {
        background: #edf1f7;
      }

      .cm-action-button {
        border: none;
        border-radius: 999px;
        padding: 7px 12px;
        font-size: 11px;
        font-weight: 700;
        cursor: pointer;
      }

      .cm-action-button:disabled {
        opacity: 0.6;
        cursor: not-allowed;
      }

      .cm-action-button--approve {
        background: #14213d;
        color: #ffffff;
      }

      .cm-action-button--decline {
        background: #edf1f7;
        color: #14213d;
      }

      .cm-error {
        margin: 10px 24px;
        padding: 10px 14px;
        background: #fff1f0;
        color: #cf1322;
        border-radius: 10px;
        font-size: 12px;
      }

      .cm-form {
        padding: 20px 24px;
        background: #ffffff;
        border-top: 1px solid #edf1f7;
        display: flex;
        flex-direction: column;
        gap: 12px;
      }

      .cm-form textarea {
        width: 100%;
        min-height: 80px;
        max-height: 160px;
        border: 1px solid #d8dde6;
        border-radius: 16px;
        padding: 12px 16px;
        font: inherit;
        font-size: 14px;
        line-height: 1.5;
        resize: none;
        box-sizing: border-box;
        transition: all 0.2s;
      }

      .cm-form textarea:focus {
        outline: none;
        border-color: #14213d;
        box-shadow: 0 0 0 3px rgba(20, 33, 61, 0.08);
      }

      .cm-form__actions {
        display: flex;
        align-items: center;
        justify-content: space-between;
      }

      .cm-form__hint {
        font-size: 11px;
        color: #94a3b8;
      }

      .cm-submit {
        background: #c97b2d;
        color: #ffffff;
        border: none;
        border-radius: 99px;
        padding: 8px 18px;
        font-size: 13px;
        font-weight: 700;
        cursor: pointer;
        transition: all 0.2s;
      }

      .cm-submit:hover:not(:disabled) {
        background: #b56b25;
      }

      .cm-submit:disabled {
        opacity: 0.5;
        cursor: not-allowed;
      }

      @media (max-width: 640px) {
        .cm-panel {
          top: 0;
          right: 0;
          width: 100vw;
          height: 100vh;
          height: 100dvh;
          max-width: none;
          max-height: none;
          border-radius: 0;
        }
      }
    `;
  }

  function toReasonLabel(tag) {
    switch (String(tag || "").toLowerCase()) {
      case "profile": return "Profil";
      case "history": return "Historique";
      case "size": return "Taille";
      case "kit": return "Kit";
      case "threshold": return "Seuil";
      case "availability": return "Disponibilite";
      case "compatibility": return "Compatibilite";
      case "safety": return "Securite";
      case "fallback": return "Contexte";
      default: return "Signal";
    }
  }

  function renderReasonTags(item, config) {
    const features = config && config.features ? config.features : {};
    const enabled = features.showReasonTags !== false;
    const tags = item && Array.isArray(item.evidenceTags) ? item.evidenceTags : [];

    if (!enabled || tags.length === 0) {
      return "";
    }

    const chips = tags
      .slice(0, 5)
      .map((tag) => `<span class="cm-reason-chip">${escapeHtml(toReasonLabel(tag))}</span>`)
      .join("");

    if (!chips) {
      return "";
    }

    return `<div class="cm-reason-chips"><span class="cm-reason-chips__label">Pourquoi:</span>${chips}</div>`;
  }

  function buildRecommendationItemKey(item, index) {
    return [
      item && item.variantId ? item.variantId : "",
      item && item.productId ? item.productId : "",
      item && (item.title || item.productTitle) ? (item.title || item.productTitle) : "",
      String(index),
    ].join("::");
  }

  function isAddableRecommendation(item) {
    return item
      && item.action === "add"
      && typeof item.variantId === "string"
      && item.variantId.trim().length > 0;
  }

  function renderRecommendationProductImage(item) {
    const imageUrl = normalizeStorefrontImageUrl(item && item.imageUrl);
    if (imageUrl) {
      return `<div class="cm-recommendation-media"><img class="cm-recommendation-media__img" src="${escapeHtml(imageUrl)}" alt="${escapeHtml(item.title || item.productTitle || "Produit recommandé")}" loading="lazy"></div>`;
    }

    return `<div class="cm-recommendation-media cm-recommendation-media--empty">Image produit</div>`;
  }

  function renderRecommendationItem(item, index, state, config) {
    const title = escapeHtml(item.title || item.productTitle || "Recommendation");
    const variant = item.variantTitle ? `<div class="cm-recommendation-meta">${escapeHtml(item.variantTitle)}</div>` : "";
    const price = item.priceLabel ? `<div class="cm-recommendation-meta">${escapeHtml(item.priceLabel)}</div>` : "";
    const reason = item.reason ? `<div class="cm-recommendation-reason">${renderInlineText(item.reason)}</div>` : "";
    const outcome = item.shopperOutcome ? `<div class="cm-recommendation-outcome">${renderInlineText(item.shopperOutcome)}</div>` : "";
    const reasons = renderReasonTags(item, config);
    const key = buildRecommendationItemKey(item, index);
    const status = state && state.recommendationStatusByKey ? state.recommendationStatusByKey[key] : null;
    const isPending = state && state.pendingRecommendationKey === key;
    const addable = isAddableRecommendation(item);
    const added = status && status.status === "added";
    const failed = status && status.status === "failed";
    const statusHtml = status && status.summary
      ? `<div class="cm-recommendation-status">${escapeHtml(status.summary)}</div>`
      : "";
    const buttonHtml = addable
      ? `<button class="cm-action-button cm-action-button--approve" type="button" data-action="add-recommendation-item" data-recommendation-key="${escapeHtml(key)}" data-variant-id="${escapeHtml(item.variantId)}" data-quantity="1" data-title="${title}" ${isPending || added ? "disabled" : ""}>${isPending ? "Ajout..." : added ? "Ajouté" : failed ? "Réessayer" : "Ajouter au panier"}</button>`
      : "";

    return `
      <article class="cm-recommendation-card">
        ${renderRecommendationProductImage(item)}
        <div class="cm-recommendation-card__body">
          <div class="cm-recommendation-title">${title}</div>
          ${variant}
          ${price}
          ${reasons}
          ${reason}
          ${outcome}
          ${statusHtml}
          ${buttonHtml ? `<div class="cm-action-buttons">${buttonHtml}</div>` : ""}
        </div>
      </article>
    `;
  }

  function renderGuidanceBlock(block, config, state) {
    if (!block || typeof block !== "object") {
      return "";
    }

    if (block.type === "recommendation_list") {
      // skip "keep" cards and "add" cards without a resolvable variant to avoid "IMAGE PRODUIT" placeholders
      const items = (Array.isArray(block.items) ? block.items : [])
        .filter((item) => item.action !== "keep" && (item.action !== "add" || (typeof item.variantId === "string" && item.variantId.trim().length > 0)))
        .slice(0, 8);
      const cards = items.map((item, index) => renderRecommendationItem(item, index, state, config)).join("");

      if (!cards) {
        return `<div class="cm-guidance-card"><strong>${escapeHtml(block.title)}</strong><p>${escapeHtml(block.summary)}</p></div>`;
      }

      const body = items.length > 1
        ? `
          <div class="cm-recommendation-slider-shell">
            <button class="cm-slider-nav" type="button" data-action="recommendation-slider-prev" aria-label="Produit recommandé précédent" disabled>&lsaquo;</button>
            <div class="cm-recommendation-slider" data-role="recommendation-slider" tabindex="0" aria-label="Actions recommandées">${cards}</div>
            <button class="cm-slider-nav" type="button" data-action="recommendation-slider-next" aria-label="Produit recommandé suivant">&rsaquo;</button>
          </div>
          <div class="cm-recommendation-dots" aria-hidden="true">${items.map((_, index) => `<span class="cm-recommendation-dot${index === 0 ? " cm-recommendation-dot--active" : ""}"></span>`).join("")}</div>
        `
        : `<div class="cm-recommendation-grid">${cards}</div>`;
      const counter = items.length > 1 ? `<span class="cm-recommendation-counter" data-role="recommendation-counter" aria-live="polite">1 / ${items.length}</span>` : "";

      return `<div class="cm-guidance-card cm-recommendation-block"><div class="cm-recommendation-block__header"><div class="cm-recommendation-block__heading"><strong>${escapeHtml(block.title)}</strong><p>${escapeHtml(block.summary)}</p></div>${counter}</div>${body}</div>`;
    }

    if (block.type === "size_summary") {
      const highlights = Array.isArray(block.highlights)
        ? block.highlights.map((item) => `<li>${escapeHtml(item)}</li>`).join("")
        : "";
      const needsReview = /corriger|review|inconsist|incoh[ée]rent(?!es)/i.test(String(block.title || ""));
      return `<div class="cm-guidance-card cm-size-summary${needsReview ? " cm-size-summary--warning" : ""}"><span class="cm-size-summary__icon" aria-hidden="true">${needsReview ? "!" : "&#10003;"}</span><div class="cm-size-summary__body"><strong>${escapeHtml(block.title)}</strong><p>${escapeHtml(block.summary)}</p>${highlights ? `<ul class="cm-size-summary__list">${highlights}</ul>` : ""}</div></div>`;
    }

    if (block.type === "comparison_table") {
      return `<div class="cm-guidance-card"><strong>${escapeHtml(block.title)}</strong><p>${escapeHtml(block.summary)}</p></div>`;
    }

    if (block.type === "budget_optimization") {
      return `<div class="cm-guidance-card"><strong>${escapeHtml(block.title)}</strong><p>${escapeHtml(block.summary)}</p></div>`;
    }

    if (block.type === "fallback_notice") {
      return `<div class="cm-guidance-card"><strong>${escapeHtml(block.title)}</strong><p>${escapeHtml(block.summary)}</p></div>`;
    }

    return "";
  }

  function describeCartAction(action) {
    if (!action || !action.payload) {
      return "Review this cart action before confirming.";
    }

    if (action.preview && action.preview.after) {
      return action.preview.after;
    }

    switch (action.payload.actionType) {
      case "add":
        return `Add ${action.payload.quantity || 1} item(s) to the cart.`;
      case "remove":
        return "Remove the selected item from the cart.";
      case "change_quantity":
        return `Change quantity to ${action.payload.quantity || 1}.`;
      case "swap_variant":
        return "Replace the selected variant in the cart.";
      default:
        return "Review this cart action before confirming.";
    }
  }

  function renderActionStatus(action, state) {
    const status = state.actionStatusById && action ? state.actionStatusById[action.actionId] : null;
    if (!status) {
      return "";
    }

    const summary = status.summary ? ` - ${escapeHtml(status.summary)}` : "";
    return `<p class="cm-action-status">Status: ${escapeHtml(status.status)}${summary}</p>`;
  }

  function isRichAddAction(action) {
    return Boolean(action && action.payload && action.payload.actionType === "add" && action.preview && action.preview.productTitle);
  }

  // Splits "Gants de Boxe Venum Contender Shockwave - Noir" into the brand line "Venum Contender"
  // and the subtitle "Gants de Boxe Shockwave - Noir", the way the storefront shows product tiles.
  function splitProductTitle(preview) {
    const title = String(preview.productTitle || "").trim();
    const vendor = String(preview.vendor || "").trim();
    const variantTitle = String(preview.variantTitle || "").trim();
    const index = vendor ? title.toLowerCase().indexOf(vendor.toLowerCase()) : -1;

    let brand = title;
    let subtitle = "";
    if (index >= 0) {
      const before = title.slice(0, index).trim();
      const afterVendor = title.slice(index + vendor.length).trim();
      const model = afterVendor.match(/^([^\s-]\S*)(.*)$/);
      brand = model ? `${title.slice(index, index + vendor.length)} ${model[1]}` : title.slice(index, index + vendor.length);
      subtitle = `${before} ${model ? model[2] : afterVendor}`.replace(/\s+/g, " ").replace(/^[\s-]+/, "").trim();
    }

    if (variantTitle && subtitle.toLowerCase().indexOf(variantTitle.toLowerCase()) < 0) {
      subtitle = subtitle ? `${subtitle} \u00b7 ${variantTitle}` : variantTitle;
    }

    return { brand, subtitle };
  }

  function renderTileStatus(action, state) {
    const status = state.actionStatusById && state.actionStatusById[action.actionId];
    if (!status || status.status === "proposed") {
      return "";
    }

    const labels = { executed: "Ajout\u00e9 au panier", declined: "Ignor\u00e9", expired: "Proposition expir\u00e9e" };
    const label = labels[status.status] || `Status: ${status.status}${status.summary ? ` - ${status.summary}` : ""}`;
    return `<p class="cm-product-tile__status cm-action-status">${escapeHtml(label)}</p>`;
  }

  function renderProductTile(action, state) {
    const preview = action.preview;
    const { brand, subtitle } = splitProductTitle(preview);
    const isPending = state.pendingActionId === action.actionId;
    const status = state.actionStatusById && state.actionStatusById[action.actionId];
    const isResolved = status && ["executed", "failed", "declined", "expired"].indexOf(status.status) >= 0;
    const actionId = escapeHtml(action.actionId);
    const media = preview.imageUrl
      ? `<img class="cm-product-tile__img" src="${escapeHtml(preview.imageUrl)}" alt="${escapeHtml(preview.productTitle)}" loading="lazy">`
      : "";
    const controls = isResolved ? "" : `
      <button class="cm-product-tile__dismiss" type="button" data-action="decline-cart-action" data-action-id="${actionId}" aria-label="Ignorer ${escapeHtml(preview.productTitle)}" ${isPending ? "disabled" : ""}>&times;</button>
      <button class="cm-product-tile__add" type="button" data-action="approve-cart-action" data-action-id="${actionId}" aria-label="Ajouter ${escapeHtml(preview.productTitle)} au panier" ${isPending ? "disabled" : ""}>${isPending ? "\u2026" : "+"}</button>
    `;
    const prices = preview.price
      ? `<p class="cm-product-tile__prices${preview.compareAtPrice ? " cm-product-tile__prices--sale" : ""}">${preview.compareAtPrice ? `<span class="cm-product-tile__was">${escapeHtml(preview.compareAtPrice)}</span>` : ""}${escapeHtml(preview.price)}</p>`
      : "";

    return `
      <div class="cm-product-tile" ${preview.reason ? `title="${escapeHtml(preview.reason)}"` : ""}>
        <div class="cm-product-tile__media">${media}${controls}</div>
        ${preview.discountLabel ? `<p class="cm-product-tile__discount">${escapeHtml(preview.discountLabel)}</p>` : ""}
        <p class="cm-product-tile__brand">${escapeHtml(brand)}</p>
        ${subtitle ? `<p class="cm-product-tile__subtitle">${escapeHtml(subtitle)}</p>` : ""}
        ${prices}
        ${renderTileStatus(action, state)}
      </div>
    `;
  }

  function hasProductSuggestions(message) {
    return Boolean(message && !shouldHoldMessageExtras(message) && Array.isArray(message.actionProposals)
      && message.actionProposals.length > 0 && message.actionProposals.every(isRichAddAction));
  }

  function renderProductSlider(actions, state) {
    const pages = Math.ceil(actions.length / 2);
    const hasNav = actions.length > 2;
    const arrows = hasNav
      ? `
        <button class="cm-slider-nav cm-product-slider__arrow cm-product-slider__arrow--prev" type="button" data-action="product-slider-prev" aria-label="Suggestions pr\u00e9c\u00e9dentes">&lsaquo;</button>
        <button class="cm-slider-nav cm-product-slider__arrow cm-product-slider__arrow--next" type="button" data-action="product-slider-next" aria-label="Suggestions suivantes">&rsaquo;</button>
      `
      : "";
    const dots = hasNav
      ? `<div class="cm-product-slider__dots" aria-hidden="true">${Array.from({ length: pages }, () => '<span class="cm-product-slider__dot"></span>').join("")}</div>`
      : "";

    return `
      <div class="cm-product-slider-shell" data-slider-key="${escapeHtml(actions[0].actionId)}">
        <div class="cm-product-slider__viewport">
          <div class="cm-product-slider${actions.length <= 2 ? " cm-product-slider--single" : ""}" data-role="product-slider" role="region" aria-label="Suggestions de produits">${actions.map((action) => renderProductTile(action, state)).join("")}</div>
          ${arrows}
        </div>
        ${dots}
      </div>
    `;
  }

  // Keeps arrows and pagination dots in sync with the slider's scroll position.
  function syncProductSlider(slider) {
    const shell = slider.closest(".cm-product-slider-shell");
    if (!shell) {
      return;
    }

    const maxScroll = slider.scrollWidth - slider.clientWidth;
    const prev = shell.querySelector('[data-action="product-slider-prev"]');
    const next = shell.querySelector('[data-action="product-slider-next"]');
    if (prev) {
      prev.disabled = slider.scrollLeft <= 1;
    }
    if (next) {
      next.disabled = slider.scrollLeft >= maxScroll - 1;
    }

    const dots = shell.querySelectorAll(".cm-product-slider__dot");
    if (dots.length > 0) {
      const ratio = maxScroll > 0 ? slider.scrollLeft / maxScroll : 0;
      const activeIndex = Math.round(ratio * (dots.length - 1));
      dots.forEach((dot, index) => dot.classList.toggle("cm-product-slider__dot--active", index === activeIndex));
    }
  }

  function bindProductSlider(slider) {
    let frame = 0;
    slider.addEventListener("scroll", () => {
      if (frame) {
        return;
      }
      frame = window.requestAnimationFrame(() => {
        frame = 0;
        syncProductSlider(slider);
      });
    }, { passive: true });

    // Touch swipes scroll natively; this adds the same drag gesture for a mouse.
    let startX = 0;
    let startScroll = 0;
    let dragging = false;
    slider.addEventListener("pointerdown", (event) => {
      if (event.pointerType !== "mouse" || event.button !== 0 || event.target.closest("button")) {
        return;
      }
      dragging = true;
      startX = event.clientX;
      startScroll = slider.scrollLeft;
    });
    slider.addEventListener("pointermove", (event) => {
      if (!dragging) {
        return;
      }
      const delta = event.clientX - startX;
      if (Math.abs(delta) > 4) {
        slider.classList.add("cm-product-slider--dragging");
      }
      slider.scrollLeft = startScroll - delta;
    });
    const endDrag = () => {
      if (!dragging) {
        return;
      }
      dragging = false;
      slider.classList.remove("cm-product-slider--dragging");
      const tile = slider.querySelector(".cm-product-tile");
      if (tile) {
        const step = tile.getBoundingClientRect().width + 10;
        slider.scrollTo({ left: Math.round(slider.scrollLeft / step) * step, behavior: "smooth" });
      }
    };
    slider.addEventListener("pointerup", endDrag);
    slider.addEventListener("pointerleave", endDrag);
    slider.addEventListener("pointercancel", endDrag);

    syncProductSlider(slider);
  }

  function normalizeStorefrontImageUrl(rawValue) {
    if (typeof rawValue !== "string" || !rawValue.trim()) {
      return "";
    }

    const trimmed = rawValue.trim();
    if (trimmed.indexOf("//") === 0) {
      return `${window.location.protocol}${trimmed}`;
    }

    return trimmed;
  }

  function pickProductJsonImage(payload, action) {
    if (!payload || typeof payload !== "object") {
      return "";
    }

    const variantId = action && action.payload && action.payload.merchandiseId
      ? String(action.payload.merchandiseId).split("/").pop()
      : "";
    const variants = Array.isArray(payload.variants) ? payload.variants : [];
    const matchedVariant = variants.find((variant) => variant && String(variant.id) === variantId);
    const variantImage = matchedVariant && matchedVariant.featured_image
      ? matchedVariant.featured_image.src || matchedVariant.featured_image.url
      : "";

    if (variantImage) {
      return normalizeStorefrontImageUrl(variantImage);
    }

    if (payload.featured_image) {
      return normalizeStorefrontImageUrl(payload.featured_image);
    }

    const images = Array.isArray(payload.images) ? payload.images : [];
    return normalizeStorefrontImageUrl(images[0] || "");
  }

  async function fetchActionProductImage(instance, action) {
    if (!action || !action.preview || action.preview.imageUrl || !action.preview.productHandle) {
      return;
    }

    try {
      const handle = encodeURIComponent(action.preview.productHandle);
      const response = await window.fetch(`/products/${handle}.js`, {
        method: "GET",
        credentials: "same-origin",
        headers: { accept: "application/json" },
      });

      if (!response.ok) {
        return;
      }

      const payload = await response.json().catch(() => null);
      const imageUrl = pickProductJsonImage(payload, action);
      if (!imageUrl) {
        return;
      }

      action.preview.imageUrl = imageUrl;
      if (action.payload && action.payload.actionType === "add") {
        instance.state.actionPreviewById[action.actionId] = { loading: true, comparisonAssetUrl: null, currentAssetUrl: null, proposedAssetUrl: null };
        void fetchKitPreview(instance, action);
      }
      render(instance);
    } catch {
      // Image preview is optional; leave the action usable if lookup fails.
    }
  }

  async function fetchRecommendationProductImage(instance, item) {
    if (!item || item.imageUrl || item._cartmindImageLookupStarted || !item.productHandle) {
      return;
    }

    item._cartmindImageLookupStarted = true;

    try {
      const handle = encodeURIComponent(item.productHandle);
      const response = await window.fetch(`/products/${handle}.js`, {
        method: "GET",
        credentials: "same-origin",
        headers: { accept: "application/json" },
      });

      if (!response.ok) {
        return;
      }

      const payload = await response.json().catch(() => null);
      const imageUrl = pickProductJsonImage(payload, {
        payload: { merchandiseId: item.variantId || "" },
      });
      if (!imageUrl) {
        return;
      }

      item.imageUrl = imageUrl;
      render(instance);
    } catch {
      // Recommendation images are progressive enhancement only.
    }
  }

  function queueRecommendationImageLookups(instance, block) {
    if (!block || block.type !== "recommendation_list" || !Array.isArray(block.items)) {
      return;
    }

    block.items.forEach((item) => {
      if (item && item.productHandle && !item.imageUrl) {
        void fetchRecommendationProductImage(instance, item);
      }
    });
  }

  const ACTION_CARD_LABELS = {
    add: { icon: "+", title: "Ajouter au panier" },
    remove: { icon: "\u2212", title: "Retirer du panier" },
    change_quantity: { icon: "#", title: "Modifier la quantit\u00e9" },
    swap_variant: { icon: "\u21c4", title: "Changer la taille / variante" },
    budget_optimization_select: { icon: "\u20ac", title: "Confirmer le plan budg\u00e9taire" },
  };

  const ACTION_STATUS_BADGES = {
    executed: { tone: "success", label: "Appliqu\u00e9", icon: "\u2713" },
    declined: { tone: "muted", label: "Ignor\u00e9", icon: "\u2715" },
    expired: { tone: "muted", label: "Proposition expir\u00e9e", icon: "\u231b" },
    failed: { tone: "error", label: "\u00c9chec", icon: "!" },
  };

  function renderActionRows(text, modifier) {
    return String(text || "")
      .split("\n")
      .filter((line) => line.trim())
      .map((line) => `<li>${escapeHtml(line.trim())}</li>`)
      .join("")
      .replace(/^(.+)$/, `<ul class="cm-action-diff__rows cm-action-diff__rows--${modifier}">$1</ul>`);
  }

  function renderActionDiff(preview, isBudgetAction) {
    if (!preview || !preview.before || isBudgetAction) {
      return "";
    }

    return `
      <div class="cm-action-diff">
        <div class="cm-action-diff__col"><span class="cm-action-diff__label">Avant</span>${renderActionRows(preview.before, "before")}</div>
        <span class="cm-action-diff__arrow" aria-hidden="true">&rarr;</span>
        <div class="cm-action-diff__col"><span class="cm-action-diff__label">Apr\u00e8s</span>${renderActionRows(preview.after, "after")}</div>
      </div>
    `;
  }

  function renderActionStatusBadge(action, state) {
    const status = state.actionStatusById && state.actionStatusById[action.actionId];
    if (!status || status.status === "proposed") {
      return "";
    }

    const badge = ACTION_STATUS_BADGES[status.status];
    if (!badge) {
      return `<p class="cm-action-status">${escapeHtml(status.status)}${status.summary ? ` - ${escapeHtml(status.summary)}` : ""}</p>`;
    }

    const detail = status.status === "executed" ? "" : status.summary;
    return `<div class="cm-action-badge cm-action-badge--${badge.tone}" role="status"><span aria-hidden="true">${badge.icon}</span><span>${escapeHtml(badge.label)}${detail ? ` \u00b7 ${escapeHtml(detail)}` : ""}</span></div>`;
  }

  function renderActionProposal(action, state) {
    if (!action || !action.payload) {
      return "";
    }

    const isBudgetAction = action.payload.actionType === "budget_optimization_select";
    const isCartAction = isBudgetAction || ["add", "remove", "change_quantity", "swap_variant"].indexOf(action.payload.actionType) >= 0;
    if (!isCartAction) {
      return `
        <div class="cm-guidance-card">
          <strong>${escapeHtml(action.toolName || "Action available")}</strong>
          <p>${escapeHtml(describeCartAction(action))}</p>
        </div>
      `;
    }

    const isPending = state.pendingActionId === action.actionId;
    const status = state.actionStatusById && state.actionStatusById[action.actionId];
    const isResolved = status && ["executed", "failed", "declined", "expired"].indexOf(status.status) >= 0;
    const imageHtml = action.preview && action.preview.imageUrl
      ? `<div class="cm-action-media"><img class="cm-action-media__img" src="${escapeHtml(action.preview.imageUrl)}" alt="${escapeHtml(action.preview.productTitle || action.preview.after || action.toolName || "Recommended product")}" loading="lazy"></div>`
      : "";
    const preview = state.actionPreviewById && state.actionPreviewById[action.actionId];
    const previewHtml = preview
      ? preview.loading
        ? `<div class="cm-kit-preview cm-kit-preview--loading">Loading visual preview…</div>`
        : preview.comparisonAssetUrl
          ? `<div class="cm-kit-preview"><img class="cm-kit-preview__img" src="${escapeHtml(preview.comparisonAssetUrl)}" alt="Cart visual comparison" loading="lazy"></div>`
          : (preview.currentAssetUrl || preview.proposedAssetUrl)
            ? `<div class="cm-kit-preview cm-kit-preview--pair">${preview.currentAssetUrl ? `<img class="cm-kit-preview__img" src="${escapeHtml(preview.currentAssetUrl)}" alt="Current" loading="lazy">` : ""}<span class="cm-kit-preview__arrow">→</span>${preview.proposedAssetUrl ? `<img class="cm-kit-preview__img" src="${escapeHtml(preview.proposedAssetUrl)}" alt="After swap" loading="lazy">` : ""}</div>`
            : ""
      : "";

    const buttonsHtml = isResolved ? "" : `
          <div class="cm-action-buttons">
            <button class="cm-action-button cm-action-button--approve" type="button" data-action="approve-cart-action" data-action-id="${escapeHtml(action.actionId)}" ${isPending ? "disabled" : ""}>${isPending ? "Application..." : action.payload.actionType === "add" ? "Ajouter au panier" : "Appliquer"}</button>
            <button class="cm-action-button cm-action-button--decline" type="button" data-action="decline-cart-action" data-action-id="${escapeHtml(action.actionId)}" ${isPending ? "disabled" : ""}>Ignorer</button>
          </div>
        `;

    const labels = ACTION_CARD_LABELS[action.payload.actionType] || { icon: "\u2022", title: action.toolName || "Cart action" };
    const diffHtml = renderActionDiff(action.preview, isBudgetAction);
    const description = diffHtml ? "" : describeCartAction(action);

    return `
      <div class="cm-action-card${isResolved ? ` cm-action-card--${status.status}` : ""}">
        <div class="cm-action-card__header">
          <span class="cm-action-card__icon" aria-hidden="true">${labels.icon}</span>
          <strong>${escapeHtml(labels.title)}</strong>
        </div>
        ${description ? `<p class="cm-action-card__text">${escapeHtml(description)}</p>` : ""}
        ${imageHtml}
        ${diffHtml}
        ${!diffHtml && !isBudgetAction && action.preview && action.preview.before ? `<p class="cm-action-preview">Avant : ${escapeHtml(action.preview.before)}</p>` : ""}
        ${previewHtml}
        ${renderActionStatusBadge(action, state)}
        ${buttonsHtml}
      </div>
    `;
  }

  function isCompatibleAddProposal(action) {
    return action
      && action.toolName === "addToCart"
      && action.payload
      && action.payload.actionType === "add"
      && action.preview
      && (action.preview.productHandle || action.preview.imageUrl);
  }

  function renderActionProposals(actions, state) {
    if (!Array.isArray(actions) || actions.length === 0) {
      return "";
    }

    if (actions.every(isRichAddAction)) {
      return renderProductSlider(actions, state);
    }

    const allCompatibleAdds = actions.length > 1 && actions.every(isCompatibleAddProposal);
    if (allCompatibleAdds) {
      return `
        <div class="cm-guidance-list cm-compatible-slider-shell">
          <button class="cm-slider-nav" type="button" data-action="compatible-slider-prev" aria-label="Previous compatible product">&lsaquo;</button>
          <div class="cm-compatible-slider" data-role="compatible-slider">${actions.map((action) => renderActionProposal(action, state)).join("")}</div>
          <button class="cm-slider-nav" type="button" data-action="compatible-slider-next" aria-label="Next compatible product">&rsaquo;</button>
        </div>
      `;
    }

    return `<div class="cm-guidance-list">${actions.map((action) => renderActionProposal(action, state)).join("")}</div>`;
  }

  function updateActionStatus(state, actionId, status, summary) {
    if (!state.actionStatusById) {
      state.actionStatusById = {};
    }

    state.actionStatusById[actionId] = {
      actionId,
      status,
      summary: summary || "",
    };
  }

  function applyUpdatedCart(state, cart) {
    if (!cart || typeof cart !== "object" || !Array.isArray(cart.items)) {
      return;
    }

    state.cart = {
      cartId: cart.cartId || state.cart.cartId,
      currencyCode: cart.currencyCode || state.cart.currencyCode || "USD",
      subtotal: cart.subtotal,
      items: cart.items.map((item) => ({
        lineId: item.lineId,
        productId: item.productId,
        productTitle: item.productTitle || undefined,
        finalLinePrice: item.finalLinePrice,
        variantId: item.variantId,
        variantTitle: item.variantTitle || undefined,
        imageUrl: item.imageUrl || undefined,
        discipline: item.discipline || undefined,
        quantity: Number(item.quantity || 1),
      })),
    };
    state.cartFingerprint = buildCartFingerprint(state.cart);
  }

  function getConfirmationUrl() {
    return "/apps/cartmind-chat/chat-actions-confirm";
  }

  async function readCartAjaxError(response) {
    const payload = await response.json().catch(() => null);
    return (payload && (payload.description || payload.message)) || `Cart request failed with status ${response.status}.`;
  }

  function normalizeAjaxMerchandiseId(rawValue) {
    if (typeof rawValue !== "string") {
      return "";
    }

    const trimmed = rawValue.trim();
    if (!trimmed) {
      return "";
    }

    const segments = trimmed.split("/");
    return segments[segments.length - 1] || trimmed;
  }

  async function postStorefrontCartMutation(path, body) {
    const response = await window.fetch(path, {
      method: "POST",
      credentials: "same-origin",
      headers: {
        "content-type": "application/json",
        accept: "application/json",
      },
      body: JSON.stringify(body),
    });

    if (!response.ok) {
      throw new Error(await readCartAjaxError(response));
    }
  }

  async function resolveLiveVariantId(preview) {
    const handle = preview && preview.productHandle;
    if (!handle) {
      return "";
    }

    try {
      const response = await window.fetch(`/products/${encodeURIComponent(handle)}.js`, {
        credentials: "same-origin",
        headers: { accept: "application/json" },
      });
      if (!response.ok) {
        return "";
      }
      const product = await response.json();
      const variants = Array.isArray(product && product.variants) ? product.variants : [];
      const wanted = preview.variantTitle ? String(preview.variantTitle).trim().toLowerCase() : "";
      const match = variants.find((variant) => variant.available && String(variant.title || "").trim().toLowerCase() === wanted)
        || (wanted ? null : variants.find((variant) => variant.available));
      return match ? String(match.id) : "";
    } catch (error) {
      return "";
    }
  }

  async function fetchLatestStorefrontCart(fallbackCart) {
    const response = await window.fetch("/cart.js", {
      method: "GET",
      credentials: "same-origin",
      headers: {
        accept: "application/json",
      },
    });

    if (!response.ok) {
      throw new Error(await readCartAjaxError(response));
    }

    const payload = await response.json().catch(() => null);
    return normalizeCartSnapshot(payload, fallbackCart);
  }

  function getCartItemCount(cart) {
    if (!cart || !Array.isArray(cart.items)) {
      return 0;
    }

    return cart.items.reduce((sum, item) => sum + Number(item && item.quantity ? item.quantity : 0), 0);
  }

  function updateThemeCartBadges(cart) {
    const cartCount = getCartItemCount(cart);
    const allCartCountSpans = document.querySelectorAll(".cart-count-bubble span.header-cart-item");
    const allCartCountBubbles = document.querySelectorAll(".cart-count-bubble");
    const drawerContexts = document.querySelectorAll(".js-menu__context");

    allCartCountSpans.forEach((span) => {
      span.textContent = String(cartCount);
    });

    allCartCountBubbles.forEach((bubble) => {
      if (cartCount > 0) {
        bubble.classList.remove("cart-item-zero");
        bubble.style.display = "";
      } else {
        bubble.classList.add("cart-item-zero");
        bubble.style.display = "none";
      }
    });

    drawerContexts.forEach((context) => {
      if (cartCount > 0) {
        context.classList.remove("cart-zero-opacity");
      } else {
        context.classList.add("cart-zero-opacity");
      }
    });
  }

  function replaceIfPresent(container, nextDocument, selector) {
    if (!container) {
      return;
    }

    const currentNode = container.querySelector(selector);
    const nextNode = nextDocument.querySelector(selector);

    if (currentNode && nextNode) {
      currentNode.replaceWith(nextNode);
    }
  }

  async function refreshThemeCartDrawer(cart) {
    const drawerContexts = Array.from(document.querySelectorAll(".js-menu__context"));

    updateThemeCartBadges(cart);

    if (drawerContexts.length === 0) {
      return;
    }

    const response = await window.fetch("/cart?view=sidecart", {
      method: "GET",
      credentials: "same-origin",
      headers: {
        accept: "text/html",
      },
    });

    if (!response.ok) {
      throw new Error(`Drawer refresh failed with status ${response.status}.`);
    }

    const html = await response.text();
    const nextDocument = new DOMParser().parseFromString(html, "text/html");

    drawerContexts.forEach((container) => {
      replaceIfPresent(container, nextDocument, ".cart-drawer-header");
      replaceIfPresent(container, nextDocument, ".shopping-cart-items");
      replaceIfPresent(container, nextDocument, ".cart-original-subtotal-mobile");
      replaceIfPresent(container, nextDocument, ".cart-all-discounts-mobile");
      replaceIfPresent(container, nextDocument, ".cart-total-mobile");
      replaceIfPresent(container, nextDocument, ".actions-toolbar-checkout");
      replaceIfPresent(container, nextDocument, ".free-shipping-progress-wrapper");
    });

    const maybeFreeShippingCheckTags = window.freeShippingCheckTags;
    if (typeof maybeFreeShippingCheckTags === "function") {
      maybeFreeShippingCheckTags();
    }

    const maybeResizeCartItemsSection = window.resizeCartItemsSection;
    if (typeof maybeResizeCartItemsSection === "function") {
      maybeResizeCartItemsSection();
    }

    document.dispatchEvent(new CustomEvent("Flits:AjaxCart:CartUpdated", {
      bubbles: true,
      detail: {
        source: "cartmind-chat",
        cart,
      },
    }));

    document.dispatchEvent(new CustomEvent("Flits:AjaxCart:CartRendered", {
      bubbles: true,
      detail: {
        source: "cartmind-chat",
        cart,
      },
    }));

    queueMountAll();
  }

  async function applyStorefrontCartAction(action, currentCart) {
    if (!action || !action.payload) {
      return currentCart;
    }

    switch (action.payload.actionType) {
      case "add": {
        const variantId = normalizeAjaxMerchandiseId(action.payload.merchandiseId);
        if (!variantId) {
          throw new Error("Requested variant is invalid for add-to-cart.");
        }

        try {
          await postStorefrontCartMutation("/cart/add.js", {
            id: variantId,
            quantity: action.payload.quantity,
          });
        } catch (error) {
          // The synced variant id can be stale; re-resolve it from the live product before giving up.
          const liveVariantId = /cannot find variant/i.test(error && error.message ? error.message : "")
            ? await resolveLiveVariantId(action.preview)
            : "";
          if (!liveVariantId || liveVariantId === variantId) {
            throw error;
          }
          await postStorefrontCartMutation("/cart/add.js", {
            id: liveVariantId,
            quantity: action.payload.quantity,
          });
          action.payload.merchandiseId = liveVariantId;
        }
        break;
      }

      case "budget_optimization_select": {
        const changes = action.payload.changes;
        if (!Array.isArray(changes) || !changes.length || !action.payload.baselineCart
          || buildCartFingerprint(currentCart) !== buildCartFingerprint(action.payload.baselineCart)) {
          throw new Error("Le panier a change. Demandez un nouveau plan budgetaire.");
        }
        await postStorefrontCartMutation("/cart/update.js", {
          updates: Object.fromEntries(changes.map((change) => [change.lineId, change.quantity])),
        });
        break;
      }

      case "remove": {
        await postStorefrontCartMutation("/cart/change.js", {
          id: action.payload.lineId,
          quantity: 0,
        });
        break;
      }

      case "change_quantity": {
        const changes = Array.isArray(action.payload.changes) && action.payload.changes.length > 0
          ? action.payload.changes
          : [{ lineId: action.payload.lineId, quantity: action.payload.quantity }];

        for (const change of changes) {
          await postStorefrontCartMutation("/cart/change.js", {
            id: change.lineId,
            quantity: change.quantity,
          });
        }
        break;
      }

      case "swap_variant": {
        const currentLine = currentCart.items.find((item) => item.lineId === action.payload.lineId);
        if (!currentLine || !currentLine.variantId) {
          throw new Error("Swap target line is no longer available in the cart.");
        }

        const nextVariantId = normalizeAjaxMerchandiseId(action.payload.newMerchandiseId);
        const previousVariantId = normalizeAjaxMerchandiseId(currentLine.variantId);
        const nextQuantity = action.payload.quantity || currentLine.quantity || 1;

        if (!nextVariantId) {
          throw new Error("Requested swap variant is invalid.");
        }

        await postStorefrontCartMutation("/cart/change.js", {
          id: action.payload.lineId,
          quantity: 0,
        });

        try {
          await postStorefrontCartMutation("/cart/add.js", {
            id: nextVariantId,
            quantity: nextQuantity,
          });
        } catch (error) {
          if (previousVariantId) {
            await postStorefrontCartMutation("/cart/add.js", {
              id: previousVariantId,
              quantity: currentLine.quantity,
            }).catch(() => undefined);
          }

          throw error;
        }
        break;
      }

      default:
        throw new Error("Unsupported Shopify cart action.");
    }

    const nextCart = await fetchLatestStorefrontCart(currentCart);
    const payload = action.payload;
    const variantQuantity = (cart, variantId) => cart.items
      .filter((item) => normalizeAjaxMerchandiseId(item.variantId || "") === normalizeAjaxMerchandiseId(variantId))
      .reduce((total, item) => total + item.quantity, 0);
    let verified = false;
    if (payload.actionType === "swap_variant") {
      const oldLine = currentCart.items.find((item) => item.lineId === payload.lineId);
      verified = Boolean(oldLine && !nextCart.items.some((item) => item.lineId === payload.lineId)
        && variantQuantity(nextCart, payload.newMerchandiseId)
          === variantQuantity(currentCart, payload.newMerchandiseId) + (payload.quantity || oldLine.quantity));
    } else if (payload.actionType === "add") {
      verified = variantQuantity(nextCart, payload.merchandiseId)
        === variantQuantity(currentCart, payload.merchandiseId) + payload.quantity;
    } else if (payload.actionType === "remove") {
      verified = !nextCart.items.some((item) => item.lineId === payload.lineId);
    } else if (payload.actionType === "budget_optimization_select") {
      verified = payload.changes.every((change) => (nextCart.items.find((item) => item.lineId === change.lineId)?.quantity || 0) === change.quantity)
        && currentCart.items.filter((item) => !payload.changes.some((change) => change.lineId === item.lineId))
          .every((item) => nextCart.items.some((next) => next.lineId === item.lineId && next.quantity === item.quantity && next.variantId === item.variantId))
        && nextCart.subtotal !== undefined;
    } else if (payload.actionType === "change_quantity") {
      const changes = payload.changes && payload.changes.length ? payload.changes : [payload];
      verified = changes.every((change) => (nextCart.items.find((item) => item.lineId === change.lineId)?.quantity || 0) === change.quantity);
    }
    if (!verified) {
      throw new Error("Shopify cart verification failed. Refresh the cart before requesting another change.");
    }
    return nextCart;
  }

  async function addRecommendationItemToCart(instance, input) {
    const state = instance.state;
    const key = input.key || "";
    const variantId = normalizeAjaxMerchandiseId(input.variantId || "");
    const quantity = Number(input.quantity || 1) > 0 ? Number(input.quantity || 1) : 1;

    if (!variantId) {
      return;
    }

    if (!state.recommendationStatusByKey) {
      state.recommendationStatusByKey = {};
    }

    state.pendingRecommendationKey = key;
    state.error = "";
    state.recommendationStatusByKey[key] = {
      status: "pending",
      summary: "Ajout au panier en cours...",
    };
    render(instance);

    try {
      await postStorefrontCartMutation("/cart/add.js", {
        id: variantId,
        quantity,
      });

      const nextCart = await fetchLatestStorefrontCart(state.cart);
      applyUpdatedCart(state, nextCart);
      await refreshThemeCartDrawer(nextCart);
      state.recommendationStatusByKey[key] = {
        status: "added",
        summary: `${input.title || "Produit"} ajouté au panier.`,
      };
      state.statusMessage = "Produit recommandé ajouté au panier.";
    } catch (error) {
      const message = error instanceof Error ? error.message : "Impossible d'ajouter ce produit au panier.";
      state.recommendationStatusByKey[key] = {
        status: "failed",
        summary: message,
      };
      state.error = message;
      state.statusMessage = "Ajout au panier impossible.";
    } finally {
      state.pendingRecommendationKey = "";
      render(instance);
    }
  }

  async function fetchKitPreview(instance, action) {
    const state = instance.state;
    if (!state.kitPreviewUrl || !action || !action.payload) {
      return;
    }

    const canPreviewSwap = action.payload.actionType === "swap_variant";
    const canPreviewAdd = action.payload.actionType === "add" && action.preview && action.preview.imageUrl;

    if (!canPreviewSwap && !canPreviewAdd) {
      return;
    }

    try {
      const cartItems = state.cart.items.map((item) => ({
        lineId: item.lineId,
        productId: item.productId,
        variantId: item.variantId,
        productTitle: item.productTitle,
        variantTitle: item.variantTitle,
        imageUrl: item.imageUrl,
        discipline: item.discipline,
        quantity: item.quantity,
      }));

      if (canPreviewAdd) {
        cartItems.push({
          lineId: `proposal-${action.actionId}`,
          productId: action.payload.merchandiseId,
          variantId: action.payload.merchandiseId,
          productTitle: action.preview.after || action.toolName || "Recommended product",
          variantTitle: "",
          imageUrl: action.preview.imageUrl,
          discipline: "",
          quantity: Number(action.payload.quantity || 1),
        });
      }

      const response = await window.fetch(state.kitPreviewUrl, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          shop: state.config.shop,
          sessionId: state.sessionId,
          cartId: state.cart.cartId || "",
          ...(canPreviewSwap ? { selectedLineId: action.payload.lineId, proposedVariantId: action.payload.newMerchandiseId } : {}),
          currencyCode: state.cart.currencyCode || "USD",
          surface: state.config.surface || "cart_drawer",
          cart: {
            items: cartItems,
          },
        }),
      });

      const payload = await response.json().catch(() => null);
      if (payload && payload.ok && payload.comparison) {
        state.actionPreviewById[action.actionId] = {
          loading: false,
          comparisonAssetUrl: payload.comparison.comparisonAssetUrl || null,
          currentAssetUrl: payload.comparison.currentAssetUrl || null,
          proposedAssetUrl: payload.comparison.proposedAssetUrl || null,
        };
      } else if (payload && payload.ok && payload.preview) {
        state.actionPreviewById[action.actionId] = {
          loading: false,
          comparisonAssetUrl: null,
          currentAssetUrl: null,
          proposedAssetUrl: payload.preview.assetUrl || null,
        };
      } else {
        state.actionPreviewById[action.actionId] = { loading: false, comparisonAssetUrl: null, currentAssetUrl: null, proposedAssetUrl: null };
      }
    } catch {
      state.actionPreviewById[action.actionId] = { loading: false, comparisonAssetUrl: null, currentAssetUrl: null, proposedAssetUrl: null };
    }

    render(instance);
  }

  async function submitActionConfirmation(instance, action, decision) {
    const state = instance.state;
    const existingStatus = state.actionStatusById && state.actionStatusById[action.actionId];
    if (state.pendingActionId || (existingStatus && existingStatus.status !== "proposed")) {
      return false;
    }
    if (!(Date.parse(action.expiresAt) > Date.now())) {
      updateActionStatus(state, action.actionId, "expired", "Request a new proposal before confirming.");
      render(instance);
      return false;
    }
    state.pendingActionId = action.actionId;
    state.error = "";
    render(instance);

    try {
      await ensureBootstrap(instance);
      if (decision === "approve") {
        const latestCart = await fetchLatestStorefrontCart(state.cart);
        if (action.payload.actionType === "budget_optimization_select"
          && (!action.payload.baselineCart || buildCartFingerprint(latestCart) !== buildCartFingerprint(action.payload.baselineCart))) {
          throw new Error("Le panier ou ses prix ont change. Demandez un nouveau plan budgetaire.");
        }
        if (action.payload.actionType === "swap_variant") {
          const line = latestCart.items.find((item) => item.lineId === action.payload.lineId);
          if (!line || (action.payload.quantity != null && line.quantity !== action.payload.quantity)) {
            throw new Error("The cart changed before confirmation. Request a new proposal.");
          }
        }
        applyUpdatedCart(state, latestCart);
      }

      const response = await window.fetch(getConfirmationUrl(), {
        method: "POST",
        headers: {
          "content-type": "application/json",
        },
        body: JSON.stringify({
          shop: state.config.shop,
          sessionKey: action.sessionKey,
          actionId: action.actionId,
          confirmationToken: action.confirmationToken,
          decision,
          actionType: action.payload.actionType === "budget_optimization_select" ? "budget_optimization_select" : "cart_tool",
          ...(action.payload.actionType === "budget_optimization_select" ? {
            optimizationContextId: action.payload.optimizationContextId,
            candidateIds: action.payload.candidateIds,
          } : {}),
          cart: state.cart,
        }),
      });

      const payload = await response.json().catch(() => null);

      if (!response.ok || !payload || payload.ok !== true || !payload.result) {
        throw new Error((payload && payload.error && payload.error.message) || `Confirmation failed with status ${response.status}.`);
      }

      let nextCart = payload.result.cart;

      if (decision === "approve") {
        if (payload.result.idempotentReplay || payload.result.status !== "executed") {
          throw new Error("This action is already resolved or was not approved. No Shopify mutation was replayed.");
        }
        const approvedAction = action.payload.actionType === "budget_optimization_select"
          ? { ...action, payload: { ...action.payload, changes: payload.result.changes } }
          : action;
        nextCart = await applyStorefrontCartAction(approvedAction, state.cart);
      }

      const summary = decision === "approve"
        ? (action.payload.actionType === "budget_optimization_select"
          ? `Plan applique et verifie dans Shopify. Sous-total reel : ${new Intl.NumberFormat("fr-FR", { style: "currency", currency: nextCart.currencyCode }).format(Number(nextCart.subtotal))}.`
          : "Modification verifiee dans le panier Shopify.")
        : "Modification annulee. Aucun changement du panier.";
      updateActionStatus(state, payload.result.actionId, payload.result.status, summary);
      if (nextCart) {
        applyUpdatedCart(state, nextCart);
        await refreshThemeCartDrawer(nextCart).catch((error) => {
          state.error = error instanceof Error ? error.message : "Drawer refresh failed.";
        });
      }
      state.statusMessage = summary;
      return true;
    } catch (error) {
      const message = error instanceof Error ? error.message : "Unable to confirm this cart action.";
      updateActionStatus(state, action.actionId, "failed", message);
      state.error = message;
      state.statusMessage = "Action confirmation failed.";
      return false;
    } finally {
      state.pendingActionId = "";
      render(instance);
    }
  }

  function buildMessagesPayload(messages, pendingUserMessage, state) {
    const payload = [];

    for (let index = 0; index < messages.length; index += 1) {
      const message = messages[index];

      if (!message || !message.content || !message.content.trim()) {
        continue;
      }

      const actionStatuses = (message.actionProposals || []).map((action) => {
        const status = state.actionStatusById && state.actionStatusById[action.actionId];
        return `${action.toolName}: ${status ? status.status : "proposed"}. ${status ? status.summary : "Awaiting approval; not executed."}`;
      });
      payload.push({
        role: message.role,
        content: message.content + (actionStatuses.length ? `\n[CartMind action results: ${actionStatuses.join("; ")}]` : ""),
      });
    }

    payload.push({
      role: "user",
      content: pendingUserMessage,
    });

    return payload;
  }

  function extractSsePayloads(buffer) {
    const frames = buffer.split("\n\n");
    const remainder = frames.pop() || "";
    const payloads = [];

    for (let index = 0; index < frames.length; index += 1) {
      const lines = frames[index].split("\n");
      for (let lineIndex = 0; lineIndex < lines.length; lineIndex += 1) {
        const line = lines[lineIndex];
        if (line.indexOf("data: ") === 0) {
          payloads.push(line.slice(6));
        }
      }
    }

    return { payloads, remainder };
  }

  function isAssistantTyping(message) {
    return Boolean(message && message.role === "assistant" && message._cartmindTypingActive);
  }

  function shouldHoldMessageExtras(message) {
    return Boolean(message && message.role === "assistant" && (message._cartmindAwaitingStream || message._cartmindTypingActive));
  }

  function renderMessageContent(message, state) {
    const fallback = message.role === "assistant" && state.sending ? "Thinking..." : "";
    const content = renderInlineText(message.content || fallback);
    return `${content}${isAssistantTyping(message) ? '<span class="cm-typing-cursor" aria-hidden="true">|</span>' : ""}`;
  }

  function updateMessageContentDom(instance, message) {
    if (!instance || !instance.mountNode || !message || !message.id) {
      return false;
    }

    const selector = `[data-message-id="${String(message.id).replace(/"/g, "\\\"")}"] .cm-message__content`;
    const contentElement = instance.mountNode.querySelector(selector);
    if (!contentElement) {
      return false;
    }

    contentElement.innerHTML = renderMessageContent(message, instance.state);

    const messagesContainer = instance.mountNode.querySelector(".cm-messages");
    if (messagesContainer) {
      messagesContainer.scrollTop = messagesContainer.scrollHeight;
    }

    return true;
  }

  function resolveTypingWaiters(message) {
    if (!message || !Array.isArray(message._cartmindTypingResolvers)) {
      return;
    }

    const resolvers = message._cartmindTypingResolvers.splice(0);
    resolvers.forEach((resolve) => resolve());
  }

  function scheduleTypewriterTick(instance, message) {
    if (!message || message._cartmindTypingTimer) {
      return;
    }

    message._cartmindTypingActive = true;
    message._cartmindTypingTimer = window.setTimeout(() => {
      message._cartmindTypingTimer = null;
      const fullContent = message._cartmindFullContent || "";
      const visibleContent = message.content || "";

      if (visibleContent.length < fullContent.length) {
        message.content = fullContent.slice(0, visibleContent.length + 1);
        updateMessageContentDom(instance, message);
        scheduleTypewriterTick(instance, message);
        return;
      }

      if (message._cartmindStreamComplete) {
        message._cartmindTypingActive = false;
        updateMessageContentDom(instance, message);
        resolveTypingWaiters(message);
      }
    }, TYPEWRITER_INTERVAL_MS);
  }

  function appendAnimatedTextDelta(instance, message, text) {
    if (!text) {
      return;
    }

    message._cartmindFullContent = `${message._cartmindFullContent || message.content || ""}${text}`;
    scheduleTypewriterTick(instance, message);
  }

  function completeAnimatedMessage(instance, message) {
    if (!message) {
      return;
    }

    message._cartmindStreamComplete = true;
    if ((message.content || "").length >= (message._cartmindFullContent || "").length) {
      message._cartmindTypingActive = false;
      updateMessageContentDom(instance, message);
      resolveTypingWaiters(message);
      return;
    }

    scheduleTypewriterTick(instance, message);
  }

  function waitForAnimatedMessage(message) {
    if (!message || !message._cartmindTypingActive) {
      return Promise.resolve();
    }

    return new Promise((resolve) => {
      if (!Array.isArray(message._cartmindTypingResolvers)) {
        message._cartmindTypingResolvers = [];
      }

      message._cartmindTypingResolvers.push(resolve);
    });
  }

  function render(instance) {
    const state = instance.state;
    saveConversationHistory(state);
    const labels = state.config.labels || {};
    console.log(`[CartMind] Rendering state:`, { panelOpen: state.panelOpen, cartItems: state.cart.items.length });
    const totalItems = state.cart.items.reduce((sum, item) => sum + Number(item.quantity || 0), 0);
    const subtitle = totalItems > 0
      ? `${totalItems} item${totalItems > 1 ? "s" : ""} detected in cart`
      : "Waiting for cart items";
    const cartSummaryOpen = Boolean(state.cartSummaryOpen);
    const cartLines = totalItems > 0
      ? `
        <button class="cm-cart-summary__head" type="button" data-action="toggle-cart-summary" aria-expanded="${cartSummaryOpen}" title="${cartSummaryOpen ? "R\u00e9duire" : "Voir les produits"}">
          <span class="cm-cart-summary__title">Votre panier</span>
          <span class="cm-cart-summary__count">${totalItems} article${totalItems > 1 ? "s" : ""}</span>
          <span class="cm-cart-summary__chevron" aria-hidden="true">${cartSummaryOpen ? "&#9650;" : "&#9660;"}</span>
        </button>
        ${cartSummaryOpen ? `<ul class="cm-cart-summary__list">` : `<ul class="cm-cart-summary__list" hidden>`}${state.cart.items.map((item) => `
          <li class="cm-cart-summary__item">
            <span class="cm-cart-summary__name"><span class="cm-cart-summary__product" title="${escapeHtml(item.productTitle || "Produit")}">${escapeHtml(item.productTitle || "Produit")}</span>${item.variantTitle && item.variantTitle !== "Default Title" ? `<span class="cm-cart-summary__variant">${escapeHtml(item.variantTitle)}</span>` : ""}</span>
            <span class="cm-cart-summary__qty" aria-label="Quantit\u00e9 ${escapeHtml(item.quantity)}">&times;${escapeHtml(item.quantity)}</span>
          </li>`).join("")}</ul>
      `
      : "Ajoutez au moins un produit pour activer les r\u00e9ponses bas\u00e9es sur le panier.";
    const messagesHtml = state.messages.map((message) => `
      <article class="cm-message cm-message--${escapeHtml(message.role)}${hasProductSuggestions(message) ? " cm-message--wide" : ""}" data-message-id="${escapeHtml(message.id || "")}">
        <span class="cm-message__label">${message.role === "assistant" ? "CartMind" : "You"}</span>
        <div class="cm-message__content">${renderMessageContent(message, state)}</div>
        ${!shouldHoldMessageExtras(message) && Array.isArray(message.guidanceBlocks) && message.guidanceBlocks.length > 0
          ? `<div class="cm-guidance-list">${message.guidanceBlocks.map((block) => renderGuidanceBlock(block, state.config, state)).join("")}</div>`
          : ""}
        ${!shouldHoldMessageExtras(message) && Array.isArray(message.actionProposals) && message.actionProposals.length > 0
          ? renderActionProposals(message.actionProposals, state)
          : ""}
      </article>
    `).join("");

    // render() rebuilds the DOM: only animate the panel when it actually opens, not on every re-render
    const panelOpening = state.panelOpen && !instance.panelWasOpen;
    instance.panelWasOpen = state.panelOpen;

    // Remember each suggestion slider's position so a re-render does not snap it back to the start.
    const sliderScroll = {};
    instance.mountNode.querySelectorAll(".cm-product-slider-shell").forEach((shell) => {
      const track = shell.querySelector('[data-role="product-slider"]');
      if (track) {
        sliderScroll[shell.getAttribute("data-slider-key")] = track.scrollLeft;
      }
    });

    instance.mountNode.innerHTML = `
      <div class="cm-root">
        ${state.config.features && state.config.features.showChatEntry === false && state.panelOpen ? "" : `
          <button class="cm-launcher" type="button" data-action="toggle-panel" aria-expanded="${state.panelOpen ? "true" : "false"}">
            <span class="cm-launcher__badge">AI</span>
            <span class="cm-launcher__title">${escapeHtml(labels.launcherLabel || "Chat")}</span>
          </button>
        `}
        <section class="cm-panel${panelOpening ? " cm-panel--opening" : ""}" ${state.panelOpen ? "" : "hidden"}>
          <header class="cm-panel__header">
            <div>
              <h1 class="cm-panel__title">${escapeHtml(labels.panelTitle || state.config.panelTitle || "Assistant")}</h1>
              <div class="cm-panel__meta">${escapeHtml(state.statusMessage || subtitle)}</div>
            </div>
            <div class="cm-panel__tools">
              <button class="cm-icon-button" type="button" data-action="toggle-history" title="${state.historyOpen ? "Retour au chat" : "Historique des conversations"}" aria-label="${state.historyOpen ? "Retour au chat" : "Historique des conversations"}" aria-pressed="${state.historyOpen}">${state.historyOpen ? "&#8592;" : "&#9719;"}</button>
              <button class="cm-icon-button" type="button" data-action="new-conversation" title="Nouvelle conversation" aria-label="Nouvelle conversation" ${conversationBusy(state) ? "disabled" : ""}>+</button>
              <button class="cm-icon-button" type="button" data-action="close-panel" title="R&#233;duire le chat" aria-label="R&#233;duire le chat">&#8722;</button>
            </div>
          </header>
          <div class="cm-panel__body">
            ${state.historyStorageUnavailable ? '<div class="cm-history__notice" role="status">Sauvegarde indisponible dans ce navigateur.</div>' : ""}
            ${state.historyOpen ? `
              <section class="cm-history" aria-label="Historique des conversations">
                <h2>Conversations</h2>
                ${state.conversations.length ? state.conversations.map((entry) => {
                  const firstMessage = entry.messages.find((message) => message.role === "user");
                  const title = (firstMessage ? firstMessage.content : entry.draft || "Nouvelle conversation").slice(0, 80);
                  return `<div class="cm-history__row">
                    <button class="cm-history__open" type="button" data-conversation-id="${escapeHtml(entry.id)}" data-action="open-conversation" aria-current="${entry.id === state.conversationId}" ${conversationBusy(state) ? "disabled" : ""}>
                      <strong>${escapeHtml(title)}</strong><time datetime="${new Date(entry.updatedAt).toISOString()}">${escapeHtml(new Date(entry.updatedAt).toLocaleString("fr-FR", { dateStyle: "medium", timeStyle: "short" }))}</time>
                    </button>
                    <button class="cm-icon-button" type="button" data-conversation-id="${escapeHtml(entry.id)}" data-action="delete-conversation" title="Supprimer la conversation" aria-label="Supprimer la conversation : ${escapeHtml(title)}" ${conversationBusy(state) ? "disabled" : ""}>&#215;</button>
                  </div>`;
                }).join("") : '<p class="cm-history__empty">Aucune conversation.</p>'}
              </section>
            ` : `
            <div class="cm-cart-summary">${cartLines}</div>
            <div class="cm-messages">${messagesHtml}</div>
            ${state.error ? `<div class="cm-error">${escapeHtml(state.error)}</div>` : ""}
            <form class="cm-form" data-role="chat-form">
              <textarea name="message" placeholder="Posez une question sur la taille, les comparaisons ou ce qui va bien avec ce panier." ${state.sending || totalItems === 0 ? "disabled" : ""}>${escapeHtml(state.draft)}</textarea>
              <div class="cm-form__actions">
                <span class="cm-form__hint">${totalItems === 0 ? "Cart required" : "Cart-aware assistant"}</span>
                <button class="cm-submit" type="submit" ${state.sending || totalItems === 0 ? "disabled" : ""}>${state.sending ? "Sending..." : "Send"}</button>
              </div>
            </form>
            `}
          </div>
        </section>
      </div>
    `;

    const toggleButton = instance.mountNode.querySelector('[data-action="toggle-panel"]');
    const closeButton = instance.mountNode.querySelector('[data-action="close-panel"]');
    const form = instance.mountNode.querySelector('[data-role="chat-form"]');
    const textarea = instance.mountNode.querySelector('textarea[name="message"]');
    const messagesContainer = instance.mountNode.querySelector(".cm-messages");
    const actionButtons = instance.mountNode.querySelectorAll("[data-action-id][data-action]");
    const recommendationButtons = instance.mountNode.querySelectorAll('[data-action="add-recommendation-item"]');
    const sliderButtons = instance.mountNode.querySelectorAll('[data-action="compatible-slider-prev"], [data-action="compatible-slider-next"], [data-action="recommendation-slider-prev"], [data-action="recommendation-slider-next"], [data-action="product-slider-prev"], [data-action="product-slider-next"]');

    instance.mountNode.querySelectorAll(".cm-product-slider-shell").forEach((shell) => {
      const track = shell.querySelector('[data-role="product-slider"]');
      if (!track) {
        return;
      }

      const saved = sliderScroll[shell.getAttribute("data-slider-key")];
      if (saved) {
        track.scrollLeft = saved;
      }
      bindProductSlider(track);
    });

    if (toggleButton) {
      toggleButton.addEventListener("click", () => {
        state.panelOpen = !state.panelOpen;
        state.panelMinimized = !state.panelOpen;
        render(instance);
        instance.mountNode.querySelector(state.panelOpen ? '[data-action="close-panel"]' : '[data-action="toggle-panel"]')?.focus();
      });
    }

    if (closeButton) {
      closeButton.addEventListener("click", () => {
        state.panelOpen = false;
        state.panelMinimized = true;
        render(instance);
        instance.mountNode.querySelector('[data-action="toggle-panel"]')?.focus();
      });
    }

    instance.mountNode.querySelector('[data-action="toggle-cart-summary"]')?.addEventListener("click", () => {
      state.cartSummaryOpen = !state.cartSummaryOpen;
      render(instance);
      instance.mountNode.querySelector('[data-action="toggle-cart-summary"]')?.focus();
    });
    instance.mountNode.querySelector('[data-action="toggle-history"]')?.addEventListener("click", () => {
      state.historyOpen = !state.historyOpen;
      render(instance);
      instance.mountNode.querySelector('[data-action="toggle-history"]')?.focus();
    });
    instance.mountNode.querySelector('[data-action="new-conversation"]')?.addEventListener("click", () => {
      switchConversation(instance, null);
    });
    instance.mountNode.querySelectorAll('[data-action="open-conversation"], [data-action="delete-conversation"]').forEach((button) => {
      button.addEventListener("click", () => {
        if (conversationBusy(state)) return;
        const entry = state.conversations.find((item) => item.id === button.getAttribute("data-conversation-id"));
        if (!entry) return;
        if (button.getAttribute("data-action") === "open-conversation") {
          if (entry.id === state.conversationId) {
            state.historyOpen = false;
            render(instance);
          } else {
            switchConversation(instance, entry);
          }
        } else {
          if (entry.id === state.conversationId) switchConversation(instance, null);
          state.conversations = state.conversations.filter((item) => item.id !== entry.id);
          state.historyOpen = true;
          render(instance);
          instance.mountNode.querySelector('[data-action="toggle-history"]')?.focus();
        }
      });
    });

    if (textarea) {
      textarea.addEventListener("input", (event) => {
        state.draft = event.target.value;
        saveConversationHistory(state);
      });
    }

    if (form) {
      form.addEventListener("submit", (event) => {
        event.preventDefault();
        void submitMessage(instance);
      });
    }

    if (actionButtons && actionButtons.length > 0) {
      actionButtons.forEach((button) => {
        button.addEventListener("click", () => {
          const actionId = button.getAttribute("data-action-id") || "";
          const actionType = button.getAttribute("data-action") || "";
          const action = state.messages
            .flatMap((message) => Array.isArray(message.actionProposals) ? message.actionProposals : [])
            .find((item) => item && item.actionId === actionId);

          if (!action) {
            return;
          }

          void submitActionConfirmation(
            instance,
            action,
            actionType === "approve-cart-action" ? "approve" : "decline",
          );
        });
      });
    }

    if (recommendationButtons && recommendationButtons.length > 0) {
      recommendationButtons.forEach((button) => {
        button.addEventListener("click", () => {
          void addRecommendationItemToCart(instance, {
            key: button.getAttribute("data-recommendation-key") || "",
            variantId: button.getAttribute("data-variant-id") || "",
            quantity: button.getAttribute("data-quantity") || "1",
            title: button.getAttribute("data-title") || "Produit recommandé",
          });
        });
      });
    }

    if (sliderButtons && sliderButtons.length > 0) {
      instance.mountNode.querySelectorAll('[data-role="recommendation-slider"]').forEach((slider) => {
        const shell = slider.closest(".cm-recommendation-slider-shell");
        const block = slider.closest(".cm-recommendation-block");
        const cards = slider.querySelectorAll(".cm-recommendation-card");
        const dots = block ? block.querySelectorAll(".cm-recommendation-dot") : [];
        const counter = block ? block.querySelector('[data-role="recommendation-counter"]') : null;
        const prev = shell ? shell.querySelector('[data-action="recommendation-slider-prev"]') : null;
        const next = shell ? shell.querySelector('[data-action="recommendation-slider-next"]') : null;
        const sync = () => {
          const width = cards[0] ? cards[0].getBoundingClientRect().width + 12 : slider.clientWidth;
          const index = Math.max(0, Math.min(cards.length - 1, Math.round(slider.scrollLeft / Math.max(width, 1))));
          dots.forEach((dot, dotIndex) => dot.classList.toggle("cm-recommendation-dot--active", dotIndex === index));
          if (counter) counter.textContent = `${index + 1} / ${cards.length}`;
          if (prev) prev.disabled = index === 0;
          if (next) next.disabled = index >= cards.length - 1;
        };
        slider.addEventListener("scroll", sync, { passive: true });
        slider.addEventListener("keydown", (event) => {
          if (event.key === "ArrowRight" || event.key === "ArrowLeft") {
            event.preventDefault();
            (event.key === "ArrowRight" ? next : prev)?.click();
          }
        });
      });
      sliderButtons.forEach((button) => {
        button.addEventListener("click", () => {
          const shell = button.closest(".cm-product-slider-shell") || button.closest(".cm-compatible-slider-shell") || button.closest(".cm-recommendation-slider-shell");
          const slider = shell ? shell.querySelector('[data-role="product-slider"], [data-role="compatible-slider"], [data-role="recommendation-slider"]') : null;
          if (!slider) {
            return;
          }

          const action = button.getAttribute("data-action") || "";
          const direction = action.indexOf("-prev") > 0 ? -1 : 1;
          const firstCard = slider.querySelector(".cm-product-tile") || slider.querySelector(".cm-action-card") || slider.querySelector(".cm-recommendation-card");
          const gap = firstCard && firstCard.classList.contains("cm-product-tile") ? 10 : 12;
          const step = firstCard ? firstCard.getBoundingClientRect().width + gap : slider.clientWidth;
          slider.scrollBy({ left: direction * step * (firstCard && firstCard.classList.contains("cm-product-tile") ? 2 : 1), behavior: "smooth" });
        });
      });
    }

    if (messagesContainer) {
      messagesContainer.scrollTop = messagesContainer.scrollHeight;
    }
  }

  function bindRoot(instance, rootElement) {
    if (instance.root === rootElement && instance.shadowRoot && instance.mountNode) {
      return;
    }

    instance.root = rootElement;
    instance.shadowRoot = rootElement.shadowRoot || rootElement.attachShadow({ mode: "open" });
    const styleElement = document.createElement("style");
    const mountNode = document.createElement("div");

    styleElement.textContent = buildThemeStyles();
    mountNode.addEventListener("keydown", (event) => {
      if (event.key === "Escape" && instance.state.panelOpen) {
        event.preventDefault();
        mountNode.querySelector('[data-action="close-panel"]')?.click();
      }
    });
    instance.shadowRoot.replaceChildren(styleElement, mountNode);
    instance.mountNode = mountNode;
  }

  function createInitialState(config, restoreHistory = true) {
    const history = restoreHistory ? readConversationHistory(config) : { conversations: [], activeId: "", minimized: false };
    const active = history.conversations.find((entry) => entry.id === history.activeId);
    return {
      config,
      conversations: history.conversations,
      conversationId: active ? active.id : createSessionId(),
      historyOpen: false,
      historyStorageUnavailable: false,
      panelMinimized: history.minimized,
      cart: config.cart || { cartId: undefined, currencyCode: "USD", items: [] },
      cartFingerprint: buildCartFingerprint(config.cart || { currencyCode: "USD", items: [] }),
      panelOpen: !history.minimized && Boolean(config.features && config.features.showChatEntry === false),
      sending: false,
      draft: active ? active.draft : "",
      error: "",
      statusMessage: "",
      pendingActionId: "",
      pendingRecommendationKey: "",
      actionStatusById: {},
      recommendationStatusByKey: {},
      actionPreviewById: {},
      kitPreviewUrl: "",
      proactiveAnalysisFingerprint: "",
      proactiveAnalysisPending: false,
      sessionId: getOrCreateSessionId(config, true),
      sessionKey: "",
      streamToken: "",
      streamTokenExpiresAt: "",
      chatUrl: "",
      messages: active && active.messages.length ? active.messages : [
        {
          id: `assistant-${Date.now()}`,
          role: "assistant",
          content: (config.labels && config.labels.assistantGreeting) || config.assistantGreeting || "Posez une question sur la taille, les comparaisons ou ce qui va bien avec les articles déjà dans votre panier.",
          guidanceBlocks: [],
        },
      ],
    };
  }

  function getPlacementId(config) {
    return config.placementId || `${config.surface}:default`;
  }

  function ensureInstance(rootElement, config) {
    const placementId = getPlacementId(config);
    let instance = instances.get(placementId);

    if (!instance) {
      instance = {
        placementId,
        root: null,
        shadowRoot: null,
        mountNode: null,
        state: createInitialState(config),
        pendingCartSync: null,
      };
      instances.set(placementId, instance);
    }

    instance.state.config = config;
    bindRoot(instance, rootElement);
    return instance;
  }

  async function fetchLatestCart(instance, source) {
    try {
      const response = await window.fetch("/cart.js", {
        method: "GET",
        credentials: "same-origin",
      });

      if (!response.ok) {
        return;
      }

      const payload = await response.json().catch(() => null);
      const nextCart = normalizeCartSnapshot(payload, instance.state.cart);
      const nextFingerprint = buildCartFingerprint(nextCart);

      if (nextFingerprint === instance.state.cartFingerprint) {
        return;
      }

      instance.state.cart = nextCart;
      instance.state.cartFingerprint = nextFingerprint;
      instance.state.statusMessage = source === "mutation_observer"
        ? "Cart updated from drawer changes."
        : "Cart synced with storefront.";

      if (instance.state.cartId && nextCart.cartId && instance.state.cartId !== nextCart.cartId) {
        instance.state.sessionKey = "";
        instance.state.streamToken = "";
        instance.state.streamTokenExpiresAt = "";
        instance.state.chatUrl = "";
      }

      render(instance);
      queueProactiveAnalysis(instance, source, nextFingerprint);
    } catch {
      instance.state.statusMessage = "Unable to refresh the cart snapshot.";
      render(instance);
    }
  }

  function queueCartSync(instance, source) {
    if (instance.pendingCartSync) {
      return;
    }

    instance.pendingCartSync = window.requestAnimationFrame(() => {
      instance.pendingCartSync = null;
      void fetchLatestCart(instance, source);
    });
  }

  async function ensureBootstrap(instance) {
    const state = instance.state;
    const now = Date.now();
    const expiresAt = state.streamTokenExpiresAt ? Date.parse(state.streamTokenExpiresAt) : 0;

    if (state.sessionKey && state.streamToken && state.chatUrl && expiresAt > now + 5_000) {
      return {
        sessionKey: state.sessionKey,
        streamToken: state.streamToken,
        chatUrl: state.chatUrl,
      };
    }

    const response = await window.fetch(state.config.bootstrapUrl, {
      method: "POST",
      headers: {
        "content-type": "application/json",
      },
      body: JSON.stringify({
        shop: state.config.shop,
        cartId: state.cart.cartId,
        surface: state.config.surface,
        sessionId: state.sessionId,
        currencyCode: state.cart.currencyCode || "USD",
      }),
    });

    const payload = await response.json().catch(() => null);

    if (!response.ok || !payload || payload.ok !== true || !payload.bootstrap) {
      throw new Error((payload && payload.error && payload.error.message) || "Chat bootstrap failed.");
    }

    state.sessionKey = payload.bootstrap.sessionKey;
    state.streamToken = payload.bootstrap.streamToken;
    state.streamTokenExpiresAt = payload.bootstrap.expiresAt;
    state.chatUrl = payload.bootstrap.chatUrl;
    state.kitPreviewUrl = payload.bootstrap.kitPreviewUrl || "";
    state.cartId = payload.bootstrap.cartId || state.cart.cartId || "";

    return {
      sessionKey: state.sessionKey,
      streamToken: state.streamToken,
      chatUrl: state.chatUrl,
    };
  }

  function appendGuidanceBlock(message, block) {
    if (!message.guidanceBlocks) {
      message.guidanceBlocks = [];
    }

    message.guidanceBlocks.push(block);
  }

  function handleStreamPart(instance, message, part) {
    if (!part || typeof part !== "object") {
      return;
    }

    if (part.type === "text-delta") {
      appendAnimatedTextDelta(instance, message, part.text || "");
      return;
    }

    if (part.type === "guidance-block") {
      appendGuidanceBlock(message, part.block);
      queueRecommendationImageLookups(instance, part.block);
      render(instance);
      return;
    }

    if (part.type === "tool-action-status") {
      updateActionStatus(instance.state, part.actionId, part.status || "proposed", part.summary || "");
      if (part.cart) {
        applyUpdatedCart(instance.state, part.cart);
      }
      render(instance);
      return;
    }

    if (part.type === "comparison.result") {
      appendGuidanceBlock(message, {
        type: "comparison_table",
        title: "Product comparison",
        summary: part.comparison && part.comparison.recommendation && part.comparison.recommendation.rationale
          ? part.comparison.recommendation.rationale
          : "Comparison completed.",
      });
      render(instance);
      return;
    }

    if (part.type === "budget-optimization.result") {
      appendGuidanceBlock(message, {
        type: "budget_optimization",
        title: "Plan budgetaire",
        summary: part.optimization && part.optimization.summary ? part.optimization.summary : "Consultez les changements proposes avant de confirmer.",
      });
      render(instance);
      return;
    }

    if (part.type === "comparison.error" || part.type === "budget-optimization.error") {
      appendGuidanceBlock(message, {
        type: "fallback_notice",
        title: "Guidance unavailable",
        summary: part.error && part.error.message ? part.error.message : "The requested guidance could not be generated.",
      });
      render(instance);
      return;
    }

    if (part.type === "tool-action-proposed") {
      if (!Array.isArray(message.actionProposals)) {
        message.actionProposals = [];
      }

      message.actionProposals.push(part.action);
      updateActionStatus(instance.state, part.action.actionId, "proposed", "Awaiting confirmation.");

      if (part.action.payload && (part.action.payload.actionType === "swap_variant" || (part.action.payload.actionType === "add" && part.action.preview && part.action.preview.imageUrl))) {
        instance.state.actionPreviewById[part.action.actionId] = { loading: true, comparisonAssetUrl: null, currentAssetUrl: null, proposedAssetUrl: null };
        void fetchKitPreview(instance, part.action);
      }

      if (part.action.preview && part.action.preview.productHandle && !part.action.preview.imageUrl) {
        void fetchActionProductImage(instance, part.action);
      }

      render(instance);
      return;
    }

    if (part.type === "error") {
      throw new Error(part.message || "The chat stream returned an error.");
    }
  }

  async function streamAssistantReply(instance, assistantMessage, userText) {
    assistantMessage._cartmindAwaitingStream = true;
    try {
      await streamAssistantReplyInner(instance, assistantMessage, userText);
    } finally {
      assistantMessage._cartmindAwaitingStream = false;
      render(instance);
    }
  }

  async function streamAssistantReplyInner(instance, assistantMessage, userText) {
    const bootstrap = await ensureBootstrap(instance);
    const response = await window.fetch(bootstrap.chatUrl, {
      method: "POST",
      headers: {
        "content-type": "application/json",
      },
      body: JSON.stringify({
        shop: instance.state.config.shop,
        sessionKey: bootstrap.sessionKey,
        streamToken: bootstrap.streamToken,
        cart: instance.state.cart,
        features: instance.state.config.features || {},
        messages: buildMessagesPayload(instance.state.messages.slice(0, -2), userText, instance.state),
      }),
    });

    if (!response.ok) {
      const payload = await response.json().catch(() => null);
      throw new Error((payload && payload.error && payload.error.message) || `Chat request failed with status ${response.status}.`);
    }

    if (!response.body) {
      throw new Error("The chat stream returned no response body.");
    }

    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";

    let streamComplete = false;

    while (!streamComplete) {
      const chunk = await reader.read();

      if (chunk.done) {
        streamComplete = true;
        break;
      }

      buffer += decoder.decode(chunk.value, { stream: true });
      const extracted = extractSsePayloads(buffer);
      buffer = extracted.remainder;

      for (let index = 0; index < extracted.payloads.length; index += 1) {
        const payload = extracted.payloads[index];
        const part = JSON.parse(payload);
        handleStreamPart(instance, assistantMessage, part);
      }
    }

    completeAnimatedMessage(instance, assistantMessage);
    await waitForAnimatedMessage(assistantMessage);
  }

  function isCartMutationSyncSource(source) {
    return source === "fetch_intercept" || source === "xhr_intercept" || source === "cart_action";
  }

  function queueProactiveAnalysis(instance, source, fingerprint) {
    const state = instance.state;

    if (!isCartMutationSyncSource(source)
      || !shouldRunProactiveAnalysis(state.config)
      || !state.cart.items.length
      || state.sending
      || state.proactiveAnalysisPending
      || state.proactiveAnalysisFingerprint === fingerprint) {
      return;
    }

    state.proactiveAnalysisFingerprint = fingerprint;
    state.proactiveAnalysisPending = true;
    window.setTimeout(() => {
      void submitProactiveAnalysis(instance);
    }, 250);
  }

  async function submitProactiveAnalysis(instance) {
    const state = instance.state;

    if (state.sending || !state.cart.items.length || !shouldRunProactiveAnalysis(state.config)) {
      state.proactiveAnalysisPending = false;
      return;
    }

    const timestamp = Date.now();
    const prompt = buildProactivePrompt(state.config);
    const assistantMessage = {
      id: `assistant-proactive-${timestamp}`,
      role: "assistant",
      content: "",
      guidanceBlocks: [],
    };

    state.messages.push(assistantMessage);
    state.sending = true;
    if (!state.panelMinimized) state.panelOpen = true;
    state.error = "";
    state.statusMessage = "Analyzing updated cart...";
    render(instance);

    try {
      await streamAssistantReply(instance, assistantMessage, prompt);
      state.statusMessage = "Cart analysis updated.";
    } catch (error) {
      state.messages = state.messages.filter((message) => message.id !== assistantMessage.id);
      state.error = error instanceof Error ? error.message : "Unable to analyze the updated cart.";
      state.statusMessage = "Cart analysis failed.";
    } finally {
      state.sending = false;
      state.proactiveAnalysisPending = false;
      render(instance);
    }
  }

  async function submitMessage(instance) {
    const state = instance.state;
    const draft = state.draft.trim();

    if (!draft || state.sending || state.pendingActionId || !state.cart.items.length) {
      return;
    }

    const confirmation = /^(?:oui|yes|ok|okay|confirme|je confirme|confirm|applique|apply)[.!\s]*$/i.test(draft)
      ? "approve"
      : /^(?:non|no|annule|cancel)[.!\s]*$/i.test(draft) ? "decline" : null;
    if (confirmation) {
      const proposals = state.messages.flatMap((message) => message.actionProposals || []);
      const uniqueProposals = Array.from(new Map(proposals.map((action) => [action.actionId, action])).values());
      const pending = uniqueProposals.filter((action) => {
        const status = state.actionStatusById && state.actionStatusById[action.actionId];
        return (!status || status.status === "proposed") && Date.parse(action.expiresAt) > Date.now();
      });
      if (pending.length === 1 && ["add", "remove", "change_quantity", "swap_variant"].includes(pending[0].payload.actionType)) {
        state.draft = "";
        state.messages.push({ id: `user-${Date.now()}`, role: "user", content: draft, guidanceBlocks: [] });
        await submitActionConfirmation(instance, pending[0], confirmation);
        return;
      }
    }

    const timestamp = Date.now();
    const userMessage = {
      id: `user-${timestamp}`,
      role: "user",
      content: draft,
      guidanceBlocks: [],
    };
    const assistantMessage = {
      id: `assistant-${timestamp}`,
      role: "assistant",
      content: "",
      guidanceBlocks: [],
    };

    state.messages.push(userMessage, assistantMessage);
    state.draft = "";
    state.sending = true;
    state.panelOpen = true;
    state.error = "";
    state.statusMessage = "Contacting CartMind...";
    render(instance);

    try {
      if (/budget|optimi[sz]|maximum|plafond/i.test(draft)) {
        applyUpdatedCart(state, await fetchLatestStorefrontCart(state.cart));
      }
      await streamAssistantReply(instance, assistantMessage, draft);
      state.statusMessage = "Reply received.";
    } catch (error) {
      const fallbackMessage = (state.config.labels && state.config.labels.fallbackMessage) || state.config.fallbackMessage || "CartMind guidance is temporarily unavailable. Your cart still works normally.";
      assistantMessage.content = assistantMessage.content || fallbackMessage;
      state.error = error instanceof Error ? error.message : fallbackMessage;
      state.statusMessage = "Chat request failed.";
    } finally {
      state.sending = false;
      render(instance);
    }
  }

  function queueMountAll() {
    if (mountQueued) {
      return;
    }

    mountQueued = true;
    window.requestAnimationFrame(() => {
      mountQueued = false;
      mountAll();
    });
  }

  function mountChatWidget(element) {
    const config = readConfig(element);

    if (!config) {
      return;
    }

    const rootElement = getOrCreateDiscoveredRoot(element, config);

    if (rootElement !== element) {
      mountChatWidget(rootElement);
      return;
    }

    const instance = ensureInstance(rootElement, config);
    render(instance);
    queueCartSync(instance, "initial_config");
  }

  function notifyCartMutation(source) {
    instances.forEach((instance) => {
      queueCartSync(instance, source);
    });
  }

  function installFetchInterceptor() {
    if (fetchPatched || typeof window.fetch !== "function") {
      return;
    }

    const originalFetch = window.fetch.bind(window);
    window.fetch = function cartmindFetchInterceptor(input, init) {
      const url = extractUrl(input);

      return originalFetch(input, init).then((response) => {
        if (response.ok && isCartMutationUrl(url)) {
          notifyCartMutation("fetch_intercept");
        }
        return response;
      });
    };
    fetchPatched = true;
  }

  function installXhrInterceptor() {
    if (xhrPatched || typeof window.XMLHttpRequest === "undefined") {
      return;
    }

    const originalOpen = window.XMLHttpRequest.prototype.open;
    const originalSend = window.XMLHttpRequest.prototype.send;

    window.XMLHttpRequest.prototype.open = function cartmindOpen(method, url) {
      this.__cartmindUrl = typeof url === "string" ? url : "";
      return originalOpen.apply(this, arguments);
    };

    window.XMLHttpRequest.prototype.send = function cartmindSend() {
      this.addEventListener("load", () => {
        if (this.status >= 200 && this.status < 300 && isCartMutationUrl(this.__cartmindUrl || "")) {
          notifyCartMutation("xhr_intercept");
        }
      });
      return originalSend.apply(this, arguments);
    };

    xhrPatched = true;
  }

  function installMutationObserver() {
    if (observerStarted || !document.body) {
      return;
    }

    const observer = new MutationObserver((mutations) => {
      let shouldMount = false;
      let shouldSyncCart = false;

      for (let index = 0; index < mutations.length; index += 1) {
        const mutation = mutations[index];

        if (mutation.type === "childList") {
          const nodes = Array.from(mutation.addedNodes).concat(Array.from(mutation.removedNodes));
          if (nodes.some((node) => node instanceof HTMLElement && (
            node.matches(".js-menu__context, #main-nav, .actions-toolbar-checkout, [data-cartmind-chat-root], cart-drawer, #CartDrawer")
            || (typeof node.querySelector === "function" && node.querySelector(".js-menu__context, #main-nav, .actions-toolbar-checkout, [data-cartmind-chat-root], cart-drawer, #CartDrawer"))
          ))) {
            shouldMount = true;
            shouldSyncCart = true;
            break;
          }
        }

        if (mutation.type === "attributes" && mutation.target instanceof HTMLElement && mutation.attributeName === "class") {
          if (mutation.target.matches(".js-menu__context, .js-menu--right, .cart-drawer, #CartDrawer")) {
            shouldMount = true;
            shouldSyncCart = true;
            break;
          }
        }
      }

      if (shouldMount) {
        queueMountAll();
      }

      if (shouldSyncCart) {
        notifyCartMutation("mutation_observer");
      }
    });

    observer.observe(document.body, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ["class"],
    });

    observerStarted = true;
  }

  function installPolling() {
    if (pollStarted) {
      return;
    }

    window.setInterval(() => {
      instances.forEach((instance) => {
        queueCartSync(instance, "fallback_poll");
      });
    }, 5000);

    pollStarted = true;
  }

  function installObservers() {
    installFetchInterceptor();
    installXhrInterceptor();
    installMutationObserver();
    installPolling();
  }

  function mountAll() {
    const configScripts = document.querySelectorAll('script[type="application/json"][id^="cartmind-chat-config-"]');

    for (let index = 0; index < configScripts.length; index += 1) {
      const configScript = configScripts[index];
      const configId = configScript.id;
      const existingSource = document.querySelector(`[data-cartmind-chat-root][data-config-id="${configId}"]`);

      if (!existingSource) {
        const sourceRoot = document.createElement("div");
        sourceRoot.dataset.cartmindChatRoot = "true";
        sourceRoot.dataset.cartmindAutodiscover = "true";
        sourceRoot.dataset.configId = configId;
        sourceRoot.style.display = "none";
        document.body.appendChild(sourceRoot);
      }
    }

    const roots = document.querySelectorAll("[data-cartmind-chat-root]");
    for (let index = 0; index < roots.length; index += 1) {
      mountChatWidget(roots[index]);
    }
    installObservers();
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", mountAll, { once: true });
  } else {
    mountAll();
  }
})();
