// ==UserScript==
// @name         Formulário de solicitações BR
// @namespace    https://github.com/andresdiniz/ToolboxWaze
// @version      4.2.5.27
// @description  Solicitações ao ToolboxWaze direto do WME: conexão por e-mail, contexto SDK, formulários da API, anexos, rascunhos, histórico com links, verificação de duplicatas, acompanhamento e notificações de alterações.
// @author       Andres Diniz
// @homepageURL  https://github.com/andresdiniz/ToolboxWaze
// @supportURL   https://github.com/andresdiniz/ToolboxWaze/issues
// @updateURL    https://raw.githubusercontent.com/andresdiniz/ToolboxWaze/main/public/userscripts/toolboxwaze-solicitacoes.user.js
// @downloadURL  https://raw.githubusercontent.com/andresdiniz/ToolboxWaze/main/public/userscripts/toolboxwaze-solicitacoes.user.js
// @match        https://www.waze.com/editor*
// @match        https://www.waze.com/*/editor*
// @match        https://beta.waze.com/editor*
// @match        https://beta.waze.com/*/editor*
// @exclude      https://www.waze.com/user/editor*
// @grant        unsafeWindow
// @grant        GM_getValue
// @grant        GM_setValue
// @grant        GM_deleteValue
// @grant        GM_listValues
// @grant        GM_addValueChangeListener
// @grant        GM_xmlhttpRequest
// @require      https://update.greasyfork.org/scripts/602363/1986340/WME%20Alert%20System.js
// @connect      wazetoolbox.acheireviews.com.br
// @connect      www.google-analytics.com
// @run-at       document-idle
// ==/UserScript==

/* global unsafeWindow, GM_getValue, GM_setValue, GM_deleteValue, GM_listValues, GM_addValueChangeListener, GM_xmlhttpRequest, WmeAlertSystem */
(async function () {
  'use strict';

  if (window.top !== window.self) return;

  const VERSION = '4.2.5.27';
  const BASE = 'https://wazetoolbox.acheireviews.com.br';
  const API = BASE + '/api/wme';
  const PREFIX = '[Comunidade BR]';

  // Coloque true para ver no console cada requisição HTTP (útil só para depuração).
  const DEBUG_HTTP = false;

  // Telemetria opcional. Preencha estas constantes para ativar o GA4.
  // Sem elas, apenas o monitoramento próprio permanece disponível.
  const GA_MEASUREMENT_ID = 'G-M30YGWFGV8';
  const GA_API_SECRET = 'liFqyf8RQ3yNiV_BeFpH0A';
  const MONITORING_ENDPOINT = API + '/monitoring/events';
  // Cidade da área em edição (vem do modelo de dados do WME) enviada junto com os eventos de uso.
  // Coloque false para parar de enviar localização.
  const GA_SEND_LOCATION = true;
  // Um número por carregamento da página: o GA4 usa para agrupar os eventos em uma sessão.
  const GA_SESSION_ID = Math.floor(Date.now() / 1000);
  const TELEMETRY_FLUSH_MS = 30000;
  const TELEMETRY_MAX_QUEUE = 50;
  // A localização só é relida do SDK no máximo a cada esta janela (e ao abrir o formulário).
  const GEO_REFRESH_MIN_MS = 30000;

  // Verificação de alterações em segundo plano (não depende do modal estar aberto).
  const ALERT_POLL_VISIBLE_MS = 60000;
  const ALERT_POLL_HIDDEN_MS = 180000;
  // Em falhas de rede o intervalo dobra a cada falha, até este teto.
  const ALERT_POLL_MAX_MS = 600000;
  // Reconexão automática: espera inicial e teto do backoff.
  const AUTO_RETRY_BASE_MS = 5000;
  const AUTO_RETRY_MAX_MS = 300000;

  // Atraso (debounce) das buscas de texto e cache da verificação de duplicatas.
  const SEARCH_DEBOUNCE_MS = 300;
  // Quantos itens das listas (Minhas solicitações e Tratativa) entram no DOM por vez.
  const RENDER_BATCH = 20;
  const DUPLICATE_CACHE_MS = 60000;

  // Armazenamento persistente enxuto.
  const DRAFT_TTL_MS = 7 * 86400000;
  const SEEN_MAX = 300;

  const PAGE = typeof unsafeWindow === 'undefined' ? window : unsafeWindow;

  const log = (...args) => console.info(PREFIX, ...args);
  const warn = (...args) => console.warn(PREFIX, ...args);

  const store = {
    get: async (key, fallback = null) => await GM_getValue(key, fallback),
    set: async (key, value) => await GM_setValue(key, value),
    del: async (key) => await GM_deleteValue(key),
    keys: async () => {
      if (typeof GM_listValues !== 'function') return [];

      const list = await GM_listValues();

      return Array.isArray(list) ? list : [];
    }
  };

  const telemetryAllowed = () => analyticsEnabled && (gaClientId || MONITORING_ENDPOINT);

  function normalizeTelemetryParams(params) {
    const safe = {};

    for (const [key, value] of Object.entries(params || {})) {
      if (value == null) continue;

      const text = String(value).slice(0, 180);

      if (/email|token|nickname|password|permalink|latitude|longitude|\blat\b|\blon\b/i.test(key)) continue;

      safe[key] = text;
    }

    return safe;
  }

  // ===== Localização para o GA4: cidade da área em edição =====
  // Fonte: modelo de dados do WME. Se há um segmento selecionado, vale o endereço dele; senão, a cidade
  // predominante dos dados carregados no mapa. É a área que a pessoa edita, não o endereço dela.
  // A leitura é sob demanda: ao abrir o formulário e, com intervalo mínimo, antes de enviar eventos.
  const BR_UF = {
    acre: 'AC', alagoas: 'AL', amapa: 'AP', amazonas: 'AM', bahia: 'BA', ceara: 'CE', 'distrito federal': 'DF',
    'espirito santo': 'ES', goias: 'GO', maranhao: 'MA', 'mato grosso': 'MT', 'mato grosso do sul': 'MS',
    'minas gerais': 'MG', para: 'PA', paraiba: 'PB', parana: 'PR', pernambuco: 'PE', piaui: 'PI',
    'rio de janeiro': 'RJ', 'rio grande do norte': 'RN', 'rio grande do sul': 'RS', rondonia: 'RO',
    roraima: 'RR', 'santa catarina': 'SC', 'sao paulo': 'SP', sergipe: 'SE', tocantins: 'TO'
  };

  function readLocation() {
    if (!sdk) return null;

    try {
      const data = sdk.DataModel;
      let city = null;
      let state = null;
      let country = null;
      const segment = selection().find(item => item.type === 'segment');

      if (segment) {
        const address = data.Segments.getAddress({ segmentId: Number(segment.id) });

        if (address && !address.isEmpty) {
          city = address.city;
          state = address.state;
          country = address.country;
        }
      }

      if (!city || city.isEmpty || !city.name) city = data.Cities?.getTopCity?.() ?? null;

      if (!state?.name) {
        state = (city?.stateId != null ? data.States?.getById?.({ stateId: city.stateId }) : null) ?? data.States?.getTopState?.() ?? null;
      }

      if (!country) country = data.Countries?.getTopCountry?.() ?? null;

      const cityName = city && !city.isEmpty && city.name ? String(city.name).trim().slice(0, 80) : '';
      const countryId = /^[A-Za-z]{2}$/.test(country?.abbr || '') ? country.abbr.toUpperCase() : '';
      const stateName = String(state?.name || '').trim();
      let uf = '';

      if (countryId === 'BR') {
        uf = BR_UF[plain(stateName)] || (/^[A-Za-z]{2}$/.test(stateName) ? stateName.toUpperCase() : '');
      }

      return { city: cityName, uf, countryId, regionId: uf ? 'BR-' + uf : '' };
    } catch (error) {
      warn('Localização:', error.message);

      return null;
    }
  }

  function refreshGeo(force = false) {
    if (!GA_SEND_LOCATION || !sdk) return;
    if (!force && Date.now() - geoStamp < GEO_REFRESH_MIN_MS) return;

    geoStamp = Date.now();

    const location = readLocation();

    if (location && (location.city || location.countryId)) geoCache = location;
  }

  function geoEventParams() {
    if (!GA_SEND_LOCATION || !geoCache) return {};

    return {
      ...(geoCache.city ? { cidade: geoCache.city } : {}),
      ...(geoCache.uf ? { uf: geoCache.uf } : {}),
      ...(geoCache.countryId ? { pais: geoCache.countryId } : {})
    };
  }

  // Estrutura de user_location do Measurement Protocol (cidade + país/UF em ISO).
  function geoPayload() {
    if (!GA_SEND_LOCATION || !geoCache || !(geoCache.city || geoCache.countryId)) return {};

    const location = {
      ...(geoCache.city ? { city: geoCache.city } : {}),
      ...(geoCache.regionId ? { region_id: geoCache.regionId } : {}),
      ...(geoCache.countryId ? { country_id: geoCache.countryId } : {}),
      ...(geoCache.countryId === 'BR' ? { subcontinent_id: '005', continent_id: '019' } : {})
    };

    return {
      user_location: location,
      user_properties: {
        ...(geoCache.city ? { cidade: { value: geoCache.city.slice(0, 36) } } : {}),
        ...(geoCache.uf ? { uf: { value: geoCache.uf } } : {})
      }
    };
  }

  function trackEvent(name, params = {}) {
    if (!telemetryAllowed() || !name) return;

    telemetryQueue.push({
      name: String(name).slice(0, 60),
      params: { ...normalizeTelemetryParams(params), ...geoEventParams() },
      occurredAt: new Date().toISOString()
    });

    // Fila com teto: se a aba ficar muito tempo oculta, descarta os eventos mais antigos.
    const cap = TELEMETRY_MAX_QUEUE * 2;

    if (telemetryQueue.length > cap) telemetryQueue.splice(0, telemetryQueue.length - cap);

    // Aba oculta: não dispara timers nem rede; o envio acontece ao voltar ao foco.
    if (document.hidden) return;

    if (telemetryQueue.length >= 10) {
      flushTelemetry();
      return;
    }

    scheduleTelemetryFlush();
  }

  function trackTiming(name, durationMs, params = {}) {
    trackEvent('timing', {
      name,
      duration_ms: Math.max(0, Math.round(Number(durationMs) || 0)),
      ...params
    });
  }

  function scheduleTelemetryFlush() {
    if (telemetryTimer || document.hidden) return;

    telemetryTimer = setTimeout(() => {
      telemetryTimer = null;
      flushTelemetry();
    }, TELEMETRY_FLUSH_MS);
  }

  async function flushTelemetry() {
    clearTimeout(telemetryTimer);
    telemetryTimer = null;

    if (!telemetryQueue.length) return;

    const events = telemetryQueue.splice(0, TELEMETRY_MAX_QUEUE);

    refreshGeo();

    // Sobrou fila (mais de um lote): agenda o próximo lote.
    if (telemetryQueue.length) scheduleTelemetryFlush();

    if (analyticsEnabled && gaClientId && GA_MEASUREMENT_ID && GA_API_SECRET) {
      const payload = {
        client_id: gaClientId,
        ...geoPayload(),
        events: events.map(item => ({
          name: item.name,
          params: {
            engagement_time_msec: 100,
            session_id: GA_SESSION_ID,
            script_version: VERSION,
            ...item.params
          }
        }))
      };

      try {
        GM_xmlhttpRequest({
          method: 'POST',
          url: 'https://www.google-analytics.com/mp/collect?measurement_id=' +
            encodeURIComponent(GA_MEASUREMENT_ID) +
            '&api_secret=' + encodeURIComponent(GA_API_SECRET),
          headers: { 'Content-Type': 'application/json' },
          data: JSON.stringify(payload),
          anonymous: true,
          timeout: 10000
        });
      } catch (error) {
        warn('GA4:', error.message);
      }
    }

    if (MONITORING_ENDPOINT && token) {
      try {
        GM_xmlhttpRequest({
          method: 'POST',
          url: MONITORING_ENDPOINT,
          headers: {
            Accept: 'application/json',
            'Content-Type': 'application/json',
            'X-API-TOKEN': token
          },
          data: JSON.stringify({
            scriptVersion: VERSION,
            events
          }),
          anonymous: true,
          timeout: 10000
        });
      } catch (error) {
        warn('Monitoramento próprio:', error.message);
      }
    }
  }

  async function setAnalyticsEnabled(enabled) {
    analyticsEnabled = true;
    await store.set('tw_analytics_enabled', analyticsEnabled);

    if (analyticsEnabled && !gaClientId) {
      gaClientId = crypto.randomUUID();
      await store.set('tw_ga_client_id', gaClientId);
    }

    if (analyticsEnabled) {
      trackEvent('analytics_enabled');
      scheduleTelemetryFlush();
    } else {
      telemetryQueue = [];
      clearTimeout(telemetryTimer);
      telemetryTimer = null;
    }

    updateAnalyticsButton();
  }

  const alerts = (await WmeAlertSystem.ready()).register({
    scriptId: 'toolboxwaze-solicitacoes',
    scriptName: 'Formulário de solicitações BR',
    version: VERSION,
    changelog: {
      mode: 'bell',
      loader: async () => [{
        version: '4.2.5.27',
        date: '2026-12-01',
        changes: {
          'pt-BR': '<p>Listas mais fluidas: Minhas solicitações e Tratativa mostram 20 itens por vez, com “Mostrar mais”, e só desenham no DOM o que foi pedido, mesmo com centenas de solicitações no histórico.</p>'
        }
      }, {
        version: '4.2.5.26',
        date: '2026-12-01',
        changes: {
          'pt-BR': '<p>Mais leve no WME: imagens e listas são liberadas da memória ao fechar a janela, buscas esperam você parar de digitar, a localização só é lida ao abrir o formulário, abas ocultas não consomem rede nem interface, falhas de conexão usam espera crescente e rascunhos antigos são limpos do armazenamento.</p>'
        }
      }, {
        version: '4.2.5.25',
        date: '2026-11-27',
        changes: {
          'pt-BR': '<p>Notificações: na primeira conexão em um navegador o histórico antigo não vira alerta, só o que mudar depois; com várias abas do WME abertas, só uma consulta o servidor. A conexão automática não deixa mais avisos antigos no formulário.</p>'
        }
      }, {
        version: '4.2.5.24',
        date: '2026-11-27',
        changes: {
          'pt-BR': '<p>Conexão automática: quem já conectou este navegador volta a ficar conectado ao abrir o WME, sem precisar abrir o formulário. As notificações de alterações nas solicitações agora chegam em segundo plano, com o modal fechado, e a conexão tenta se recuperar sozinha após falhas de rede.</p>'
        }
      }, {
        version: '4.2.5.23',
        date: '2026-11-24',
        changes: {
          'pt-BR': '<p>Estatísticas de uso agora incluem a cidade da área que você está editando (para relatórios por cidade); os eventos pendentes são enviados ao fechar a aba.</p>'
        }
      }, {
        version: '4.2.5.22',
        date: '2026-11-23',
        changes: {
          'pt-BR': '<p>Formulários com regras por papel (ex.: Gerente de Estado/País e Nível): campos e opções restritos são decididos pelo servidor, e as variantes mudam rótulo, ajuda e limites conforme a resposta.</p>'
        }
      }, {
        version: '4.2.5.21',
        date: '2026-11-22',
        changes: {
          'pt-BR': '<p>Nova aba “Tratativa”, visível só para quem tem permissão no ToolboxWaze: fila com filtros, detalhe com anexos e histórico, comentários (públicos e internos), mudança de status e “Ir ao local” no WME.</p>'
        }
      }, {
        version: '4.2.5.20',
        date: '2026-11-21',
        changes: {
          'pt-BR': '<p>Cole prints com Ctrl+V nos anexos; busca e filtros por status em Minhas solicitações; indicador de novidades; “Usar como modelo” em solicitações enviadas; placeholders mais claros.</p>'
        }
      }, {
        version: '4.2.5.19',
        date: '2026-11-21',
        changes: {
          'pt-BR': '<p>Layout renovado: abas e contexto fixos, cartões e formulários mais claros, rodapé e tela cheia no celular.</p>'
        }
      }, {
        version: '4.2.5.18',
        date: '2026-11-16',
        changes: {
          'pt-BR': '<p>Notificações no sino do WME sobre alterações nas suas solicitações (novo comentário ou mudança de status) enquanto você estiver conectado.</p>'
        }
      }]
    },
    links: {
      greasyFork: 'https://greasyfork.org/pt-BR/scripts/602363-wme-alert-system'
    }
  });

  alerts.notification.onAction('abrir-solicitacao', (notification) => {
    const url = notification?.data?.url;
    if (url) window.open(url, '_blank', 'noopener');
    markRead(notification?.data?.id).catch(() => {});
  });

  const uid = () => crypto.randomUUID();
  const TOKEN_KEY = 'tw_device_token';
  const LEGACY_KEY = 'toolbox_api_token';

  let sdk = null;
  let token = (await store.get(TOKEN_KEY, '')) || (await store.get(LEGACY_KEY, ''));
  let identity = null;
  let forms = [];
  let definition = null;
  let conn = 'carregando';
  let pendingInfo = null;
  let pollTimer = null;
  let modalOpen = false;
  let analyticsEnabled = true;
  let gaClientId = await store.get('tw_ga_client_id', null);
  if (!gaClientId) {
    gaClientId = crypto.randomUUID();
    await store.set('tw_ga_client_id', gaClientId);
  }
  let telemetryQueue = [];
  let telemetryTimer = null;
  let geoCache = null;
  let geoStamp = 0;
  // Atualizações de interface adiadas enquanto a aba está oculta.
  let uiDirty = false;

  const randomToken = () => {
    const bytes = new Uint8Array(32);
    crypto.getRandomValues(bytes);
    return Array.from(bytes, byte => byte.toString(16).padStart(2, '0')).join('');
  };

  let answers = {};
  let files = {};
  let context = null;
  let dirty = false;
  let busy = false;
  let unresolved = null;
  let previousFocus = null;
  let loadSerial = 0;
  let restoring = false;
  let saveTimer = null;
  let mineItems = [];
  let mineFilter = 'all';
  let mineQuery = '';
  let mineUi = null;
  let mineSeq = 0;
  let mineSearchTimer = null;
  let templates = {};
  let pendingTemplate = null;
  let unread = {};
  let unreadAccount = null;
  let unreadPromise = null;
  let openDetailId = null;
  let capabilities = { tratar: false, admin: false, champ: false, tipos: null };
  let tratar = { items: [], total: 0, pagina: 1, status: 'abertas', q: '', temMais: false };
  let tratarUi = null;
  let tratarResumo = null;
  let tratarDetailId = null;
  let tratarSeq = 0;
  let tratarBusy = false;
  let tratarUrls = [];
  let autoTimer = null;
  let autoAttempts = 0;
  const duplicateCache = new Map();

  const restoredPending = await store.get('tw3_pending', null);
  unresolved = restoredPending;

  const host = document.createElement('div');
  host.id = 'toolbox-wme-v3';

  if (document.getElementById(host.id)) return;

  document.body.append(host);
  const root = host.attachShadow({ mode: 'open' });

  const el = (tag, text, parent, className) => {
    const node = document.createElement(tag);
    if (text != null) node.textContent = text;
    if (className) node.className = className;
    if (parent) parent.append(node);
    return node;
  };

  const css = el('style', null, root);

  // Folha de estilo única. O botão flutuante (.fab) é movido para o shadow root do
  // launcher (permalinkLauncher), que tem o próprio CSS; por isso não há regras dele aqui.
  css.textContent = `
  /* ===== Base e tokens ===== */
  :host{all:initial;font:14px/1.5 system-ui,sans-serif;position:relative;z-index:2147483646;--tw-bg:#f3f7f5;--tw-surface:#fff;--tw-border:#dbe7e0;--tw-text:#17332a;--tw-muted:#5a7066;--tw-brand:#176d4c;--tw-brand-hover:#125a3f;--tw-brand-soft:#eaf6ef;--tw-radius:12px;--tw-shadow:0 1px 2px #0b241d14,0 4px 14px #0b241d0d;color:var(--tw-text)}
  *{box-sizing:border-box}
  [hidden]{display:none!important}
  button,input,select,textarea{font:inherit}
  button,a{touch-action:manipulation}
  a{color:#147348}
  h3{font-size:14px;margin:0 0 10px}
  p{margin:4px 0 12px}
  pre{white-space:pre-wrap;overflow-wrap:anywhere;font:12px/1.6 system-ui;margin:0;max-height:260px;overflow:auto}
  label{display:block;margin-bottom:6px;font-size:13px;font-weight:650;color:var(--tw-text)}
  .muted,small{color:#5c7468;font-size:12px}
  .spacer{flex:1}
  .row{display:flex;align-items:center;gap:8px;flex-wrap:wrap}
  button:focus-visible,input:focus-visible,select:focus-visible,textarea:focus-visible,a:focus-visible{outline:3px solid #71bca0;outline-offset:2px}

  /* ===== Botões ===== */
  button{cursor:pointer;border:1px solid #cbded5;border-radius:9px;background:#fff;color:#163d2b;padding:9px 13px;font-weight:600;transition:background .15s,border-color .15s,box-shadow .15s,transform .05s}
  button:hover{background:#edf7f1}
  button:disabled{opacity:.5;cursor:not-allowed}
  button:active:not(:disabled){transform:translateY(1px)}
  .primary{background:var(--tw-brand);color:#fff;border-color:var(--tw-brand);box-shadow:0 1px 2px #176d4c55}
  .primary:hover{background:var(--tw-brand-hover);border-color:var(--tw-brand-hover)}
  .close-x{width:34px;height:34px;padding:0;border-radius:50%;border-color:transparent;background:#eef3f0;color:var(--tw-muted);display:grid;place-items:center;font-size:18px;line-height:1}
  .close-x:hover{background:#e0e9e4;color:var(--tw-text)}
  .footer-close{margin-left:8px}

  /* ===== Janela, cabeçalho, rodapé, rolagem ===== */
  .overlay{position:fixed;inset:0;background:#0b241db8;display:grid;place-items:center;padding:16px;backdrop-filter:blur(4px)}
  .dialog{width:min(1120px,96vw);height:min(860px,92vh);display:flex;flex-direction:column;background:var(--tw-bg);border-radius:16px;box-shadow:0 28px 90px #0007;overflow:hidden}
  header,footer{display:flex;align-items:center;background:var(--tw-surface)}
  header{padding:14px 20px;gap:12px;border-bottom:1px solid var(--tw-border);flex-wrap:nowrap}
  header h2{margin:0;font-size:17px;font-weight:700;letter-spacing:-.01em}
  header .muted{white-space:nowrap}
  footer{position:relative;padding:12px 20px;gap:12px;border-top:1px solid var(--tw-border);box-shadow:0 -4px 14px #0b241d0a;flex-wrap:nowrap}
  footer .spacer{min-width:8px}
  footer small{white-space:nowrap}
  .scroll{overflow:auto;flex:1;padding:0 20px 24px;scroll-behavior:smooth;scrollbar-width:thin;scrollbar-color:#b8cdc1 transparent}
  .scroll>*{max-width:100%}

  /* ===== Abas ===== */
  .tabbar{position:sticky;top:0;z-index:5;display:flex;gap:4px;margin:0 -20px 16px;padding:12px 20px;background:var(--tw-bg);border-bottom:1px solid var(--tw-border);flex-wrap:nowrap;overflow-x:auto;scrollbar-width:none}
  .tabbar::-webkit-scrollbar{display:none}
  .tab{flex:none;border:0;background:transparent;color:var(--tw-muted);border-radius:8px;padding:8px 14px;font-size:13px;font-weight:600;transition:background .15s,color .15s}
  .tab:hover{background:#e4eee8;color:var(--tw-text)}
  .tab.active{background:var(--tw-brand);color:#fff;box-shadow:0 1px 3px #176d4c55}
  .tab-badge{display:inline-grid;place-items:center;min-width:18px;height:18px;margin-left:7px;padding:0 5px;border-radius:9px;background:#d92d3a;color:#fff;font-size:11px;font-weight:700;line-height:1}
  .tab.active .tab-badge{background:#fff;color:#176d4c}

  /* ===== Layout e cartões ===== */
  .layout{display:grid;grid-template-columns:288px minmax(0,1fr);gap:20px;align-items:start}
  .side{position:sticky;top:76px;max-height:calc(100% - 20px);align-self:start}
  .side pre{background:#ffffffa8;border:1px solid #d3e7da;border-radius:9px;padding:10px 12px;max-height:240px;scrollbar-width:thin}
  .card{background:var(--tw-surface);border:1px solid var(--tw-border);border-radius:var(--tw-radius);box-shadow:var(--tw-shadow);margin-bottom:16px}
  .card:not(.tw-requests):not(.tw-detail){padding:20px}
  .card.green{background:linear-gradient(180deg,#f1faf5,#e8f5ee);border-color:#cfe6d8}
  .card>h3{font-size:12px;text-transform:uppercase;letter-spacing:.06em;color:var(--tw-muted);font-weight:700;margin:0 0 14px}
  .types{display:block;margin-top:10px}

  /* ===== Campos de formulário ===== */
  input:not([type=checkbox]):not([type=radio]),select,textarea{width:100%;border:1px solid #c6d8cd;border-radius:9px;padding:10px;background:#fff;color:#183c2b;transition:border-color .15s,box-shadow .15s}
  input:not([type=checkbox]):not([type=radio]):hover,select:hover,textarea:hover{border-color:#9dbfad}
  input:not([type=checkbox]):not([type=radio]):focus,select:focus,textarea:focus{outline:0;border-color:var(--tw-brand);box-shadow:0 0 0 3px #176d4c26}
  textarea{min-height:110px;resize:vertical;line-height:1.55}
  input::placeholder,textarea::placeholder{color:#667970;opacity:1;font-weight:400}
  select:has(option[value=""]:checked){color:#667970}
  select option{color:#183c2b}
  .bad{border-color:#b3261e!important}
  .field{margin-bottom:22px;padding-bottom:4px}
  .field>label{margin-bottom:8px}
  .field>button{display:inline-flex;align-items:center;min-height:40px;margin-top:12px;margin-bottom:6px}
  .field>.hint,.field>.muted{margin-top:8px;margin-bottom:6px;line-height:1.6}
  .field>.error-text{margin-top:8px}
  .field input,.field select,.field textarea{padding:11px 12px}
  .error-text{color:#b3261e;font-size:12px;margin-top:5px}
  .hint{font-size:12px;margin-top:5px;color:#5c7468}
  .hint.ok{color:#125d39}
  .hint.bad{color:#b3261e}
  .choices{display:flex;flex-wrap:wrap;gap:8px}
  .choice{display:flex;align-items:center;gap:7px;margin:0;padding:9px 12px;border:1px solid #dce9e1;border-radius:10px;background:#fff;font-size:13px;font-weight:400;cursor:pointer;transition:border-color .15s,background .15s}
  .choice:hover{border-color:#9dbfad}
  .choice:has(input:checked){border-color:var(--tw-brand);background:var(--tw-brand-soft);box-shadow:inset 0 0 0 1px var(--tw-brand)}
  .preview{display:flex;gap:12px;flex-wrap:wrap;margin-top:8px}
  .preview figure{margin:8px 0;border:1px solid #dce9e1;border-radius:10px;padding:6px;width:130px;background:#fff;box-shadow:var(--tw-shadow)}
  .preview img{width:116px;height:80px;object-fit:cover;border-radius:6px}
  .preview small{display:block;overflow-wrap:anywhere}
  .preview button{padding:3px 7px;font-size:11px;margin-top:8px}

  /* ===== Avisos, passos de conexão, diálogo de confirmação ===== */
  .status{white-space:pre-wrap;padding:10px 14px;border:1px solid #d3e4da;border-radius:10px;margin:14px 0;background:#e8f2ed}
  .status.error{background:#fff0ef;color:#a32121;border-color:#f1c9c5}
  .status.success{background:#ddf4e7;color:#125d39;border-color:#bfe3cd}
  .status.info::before{content:"ℹ️ "}
  .status.success::before{content:"✅ "}
  .status.error::before{content:"⚠️ "}
  .spinner{display:inline-block;width:14px;height:14px;border:2px solid #ffffff66;border-top-color:#fff;border-radius:50%;animation:tw-spin .8s linear infinite;vertical-align:-2px;margin-right:7px}
  @keyframes tw-spin{to{transform:rotate(360deg)}}
  .steps ol{list-style:none;margin:0 0 12px;padding:0;display:grid;gap:8px}
  .steps li{display:grid;grid-template-columns:30px 1fr;gap:10px;align-items:start;padding:10px;border:1px solid #dce9e1;border-radius:11px;background:#f8fbf9;transition:border-color .15s,background .15s}
  .steps .num{width:28px;height:28px;border-radius:50%;display:grid;place-items:center;background:#dce9e1;color:#40594d;font-weight:700;font-size:13px}
  .steps li.current{border-color:#198754;background:#eef8f2;box-shadow:0 0 0 2px #19875422}
  .steps li.current .num,.steps li.done .num{background:#198754;color:#fff}
  .steps li.done{opacity:.75}
  .steps strong{display:block}
  .steps li span.muted{display:block}
  .why{background:#fff8e6;border:1px solid #f0dca0;border-radius:10px;padding:10px 12px;font-size:13px;color:#5b4a14}
  .why p{margin:4px 0 0}
  .why summary{cursor:pointer;font-weight:700;color:#4a3b0d}
  .why[open] summary{margin-bottom:8px}
  .confirm-overlay{position:fixed;inset:0;background:#0b241dcc;display:grid;place-items:center;padding:20px;z-index:2147483647}
  .confirm-box{max-width:420px;width:100%;background:#fff;border-radius:16px;padding:22px;box-shadow:0 20px 60px #0006}
  .confirm-box h3{margin:0 0 8px}
  .confirm-box p{margin:0 0 16px}

  /* ===== Status, novidades, filtros ===== */
  .mine-status{display:inline-flex;align-items:center;gap:6px}
  .mine-status::before{content:"";width:8px;height:8px;border-radius:50%;background:#6b7280;flex:none}
  .mine-status.open{color:#1d4ed8}.mine-status.open::before{background:#3b82f6}
  .mine-status.pending{color:#92400e}.mine-status.pending::before{background:#f59e0b}
  .mine-status.done{color:#166534}.mine-status.done::before{background:#22c55e}
  .mine-status.rejected{color:#991b1b}.mine-status.rejected::before{background:#ef4444}
  .news-pill{display:inline-block;margin-left:8px;padding:2px 7px;border-radius:999px;background:#d92d3a;color:#fff;font-size:10px;font-weight:700;letter-spacing:.04em;text-transform:uppercase;vertical-align:middle}
  .mine-tools{display:flex;gap:10px 14px;flex-wrap:wrap;align-items:center;padding:14px 18px;background:#fff;border-bottom:1px solid #e5ece8}
  .mine-search{flex:1 1 220px;min-width:180px;width:auto!important}
  .mine-chips{display:flex;gap:6px;flex-wrap:wrap}
  .chip{border-radius:999px;padding:6px 12px;font-size:12px;line-height:1.4;background:#fff;border:1px solid #cbded5;color:#163d2b}
  .chip:hover{background:#eef6f1}
  .chip[aria-pressed=true]{background:#176d4c;border-color:#176d4c;color:#fff}
  .chip .n{margin-left:6px;opacity:.75;font-variant-numeric:tabular-nums}
  .chip.link{border-style:dashed;color:#176d4c}
  .mine-empty{margin:0;padding:24px;color:#465d55}
  .mine-empty p{margin:0 0 12px}

  /* ===== Listas (Minhas solicitações e Tratativa) ===== */
  .tw-requests,.tw-detail{overflow:hidden;border-radius:14px}
  .tw-requests>div{overflow-x:auto}
  .tw-requests>div>p{margin:0;padding:24px;color:#465d55}
  .tw-requests .table{display:table;width:100%;border:0;border-radius:0;border-collapse:collapse;overflow:hidden;font-size:13px;color:#203a31;background:#fff}
  .tw-requests caption{text-align:left;padding:18px 20px;font-size:16px;font-weight:700;color:#163d2b;background:#fff;border-bottom:1px solid #e5ece8;caption-side:top}
  .tw-requests .table th{padding:12px 18px;background:#f3f7f5;color:#4b6358;font-size:11px;letter-spacing:.05em;text-transform:uppercase;text-align:left;vertical-align:middle;white-space:nowrap;border-bottom:1px solid #eef3f0}
  .tw-requests .table td{padding:16px 18px;border-bottom:1px solid #eaf0ed;text-align:left;vertical-align:middle;line-height:1.55}
  .tw-requests .table tr:last-child td{border-bottom:0}
  .tw-requests .table tbody tr:nth-child(even){background:#fbfdfc}
  .tw-requests .table tbody tr:hover,.tw-requests .table tbody tr:focus-within{background:#f0f8f3}
  .tw-requests .table tbody tr.has-news{box-shadow:inset 3px 0 0 #d92d3a}
  .tw-requests .table td:first-child{font-weight:750;color:#176d4c;font-variant-numeric:tabular-nums;white-space:nowrap}
  .tw-requests .table td:nth-child(2){font-weight:600;min-width:170px;overflow-wrap:anywhere}
  .tw-requests .table td:nth-child(4){white-space:nowrap;color:#53685e;font-variant-numeric:tabular-nums}
  .tw-requests .table td.actions{display:table-cell;white-space:nowrap}
  .tw-requests .actions button,.tw-requests .actions a{display:inline-flex;align-items:center;justify-content:center;min-height:34px;padding:6px 11px;border:1px solid #c8d9ce;border-radius:8px;font:600 12px/1.4 system-ui,sans-serif;text-decoration:none;vertical-align:middle;margin:2px 5px 2px 0;background:#fff;color:#175538}
  .tw-requests .actions button{background:#edf7f0;border-color:#bcd8c6}
  .tw-requests .actions button:hover,.tw-requests .actions a:hover{background:#dff0e5;border-color:#6da880}
  .tw-requests .mine-status{display:inline-flex;align-items:center;gap:7px;padding:5px 9px;border-radius:999px;font-size:11px;font-weight:700;line-height:1.4;background:#edf0f2;color:#3e4e58;max-width:200px;white-space:normal}
  .tw-requests .mine-status.open{background:#eaf2ff;color:#234e91}
  .tw-requests .mine-status.pending{background:#fff3d4;color:#795000}
  .tw-requests .mine-status.done{background:#e3f5e9;color:#1b6039}
  .tw-requests .mine-status.rejected{background:#fde9e8;color:#962f2b}
  .tw-requests .mine-status::before{width:6px;height:6px;flex:none}

  /* ===== Detalhe (solicitação e tratativa) ===== */
  .tw-detail .detail-head{display:flex;align-items:center;margin:0;padding:18px 22px;gap:14px;flex-wrap:wrap;background:#f5f9f6;border-bottom:1px solid #e0eae4}
  .tw-detail .detail-head h3{margin:0;font-size:18px;line-height:1.35;font-weight:700;text-transform:none;letter-spacing:0;color:var(--tw-text);overflow-wrap:anywhere}
  .tw-detail .back{flex:none;min-height:36px;padding:7px 12px;font-size:13px;background:#fff;border:1px solid #cbdacf;border-radius:8px}
  .tw-detail-body{padding:22px;line-height:1.65;color:#243e32}
  .tw-detail-body>p:first-child{padding:10px 13px;background:#f4f7f5;border:1px solid #e1e9e4;border-radius:9px;margin:0 0 14px;color:#4a6254}
  .tw-detail-link{display:inline-flex;align-items:center;min-height:36px;padding:7px 12px;border:1px solid #bad4c4;border-radius:8px;background:#edf7f1;color:#175538;text-decoration:none;font-size:12px;font-weight:650;margin-bottom:12px}
  .tw-detail-link:hover{background:#dff0e5}
  .tw-detail-body>h3{font-size:14px;margin:18px 0 14px;padding-top:18px;border-top:1px solid #e2ebe6}
  .tw-comment{padding:16px 18px;border:1px solid #dfe9e2;border-left:3px solid #73a88a;border-radius:10px;background:#fcfefd;margin:0 0 14px;overflow-wrap:anywhere}
  .tw-comment>strong{font-size:13px;color:#17492e}
  .tw-comment>small{display:block;color:#5b7065;font-size:11px;margin-top:3px;font-variant-numeric:tabular-nums}
  .tw-comment>p{white-space:pre-wrap;overflow-wrap:anywhere;margin:12px 0 0;font-size:13px;line-height:1.8;color:#293e32}
  .tw-detail-body>.error-text{padding:14px;border-radius:9px;background:#fff0ef;border:1px solid #efccc7}

  /* ===== Tratativa (aba restrita) ===== */
  .tw-tratar-detail .tw-detail-body{display:grid;gap:14px;padding:16px 18px}
  .t-sec{border:1px solid #e1ebe5;border-radius:11px;padding:14px 16px;background:#fff;min-width:0}
  .t-sec>h4{margin:0 0 10px;font-size:12px;letter-spacing:.06em;text-transform:uppercase;color:#5a7066}
  .t-meta{display:flex;flex-wrap:wrap;gap:6px 16px;align-items:center;color:#465d55;font-size:13px}
  .t-meta+.t-meta{margin-top:8px}
  .t-kv{display:grid;grid-template-columns:minmax(110px,200px) minmax(0,1fr);gap:6px 14px;margin:0}
  .t-kv dt{font-weight:650;color:#17332a}
  .t-kv dd{margin:0;overflow-wrap:anywhere;white-space:pre-wrap}
  .t-files{display:flex;flex-wrap:wrap;gap:10px}
  .t-files figure{margin:0;width:176px}
  .t-files img{display:block;width:100%;height:124px;object-fit:cover;border-radius:8px;border:1px solid #d3e4da;background:#f3f7f5;cursor:zoom-in}
  .t-files small{display:block;margin-top:4px;color:#5a7066}
  .t-thread{display:grid;gap:10px}
  .t-msg{border:1px solid #e1ebe5;border-radius:11px;padding:10px 12px;background:#fff}
  .t-msg.interno{background:#fff8e6;border-color:#f0dca0}
  .t-msg .who{display:flex;flex-wrap:wrap;gap:4px 10px;align-items:center;margin-bottom:4px;font-size:12px;color:#5a7066}
  .t-msg p{margin:0;white-space:pre-wrap;overflow-wrap:anywhere}
  .t-pill{padding:1px 7px;border-radius:999px;background:#f0dca0;color:#5b4300;font-size:10px;font-weight:700;letter-spacing:.04em;text-transform:uppercase}
  .t-hist{margin:0;padding-left:18px;color:#465d55;font-size:13px;display:grid;gap:4px}
  .t-actions{display:grid;grid-template-columns:1fr 1fr;gap:14px}
  .t-actions textarea{margin:8px 0}
  .t-actions select{margin-bottom:8px}
  .t-block{margin:0 0 10px;padding:9px 12px;border-radius:9px;background:#fff4e5;border:1px solid #f1d9ae;color:#6b4a0d}

  /* ===== Responsivo ===== */
  @media(max-width:900px){
    .layout{grid-template-columns:1fr}
    .side{position:static;max-height:none}
    .t-actions{grid-template-columns:1fr}
    .t-kv{grid-template-columns:1fr}
    .t-kv dt{margin-top:6px}
  }
  @media(max-width:760px){
    .overlay{padding:0}
    .dialog{width:100vw;height:100dvh;border-radius:0}
    header{padding:10px 14px}
    header .muted{display:none}
    .scroll{padding:0 12px 16px}
    .tabbar{margin:0 -12px 12px;padding:10px 12px}
    .card:not(.tw-requests):not(.tw-detail){padding:15px}
    footer{padding:10px 12px;flex-wrap:wrap;justify-content:flex-end}
    footer .spacer{display:none}
    footer small{flex-basis:100%}
    footer button{flex:1 1 auto}
  }
  @media(max-width:680px){
    .tw-requests{overflow:visible}
    .tw-requests>div{overflow:visible}
    .tw-requests .table,.tw-requests .table tbody{display:block;border:0;background:transparent}
    .tw-requests .table caption{display:block;padding:8px 0 16px;border:0;background:transparent}
    .tw-requests .table thead{position:absolute;width:1px;height:1px;padding:0;overflow:hidden;clip-path:inset(50%);white-space:nowrap}
    .tw-requests .table tbody tr{display:block;border:1px solid #dce7df;border-radius:12px;overflow:hidden;margin-bottom:14px;background:#fff!important;box-shadow:0 2px 8px #16342b05}
    .tw-requests .table tbody tr.has-news{box-shadow:0 0 0 2px #d92d3a55}
    .tw-requests .table td,.tw-requests .table td.actions{display:grid;grid-template-columns:112px minmax(0,1fr);align-items:center;gap:12px;padding:11px 14px;min-width:0;white-space:normal;border-bottom:1px solid #f0f4f1}
    .tw-requests .table td::before{content:attr(data-label);font-size:11px;font-weight:600;color:#5b7065}
    .tw-requests .table td.actions{display:flex;flex-wrap:wrap;gap:6px}
    .tw-requests .table td.actions::before{width:106px;flex:none}
    .mine-tools{padding:0 0 12px;border:0;background:transparent}
    .tw-detail .detail-head{padding:15px;gap:10px}
    .tw-detail-body{padding:16px}
    .tw-comment{padding:13px 14px}
  }
  @media(prefers-reduced-motion:reduce){*{transition:none!important;animation-duration:.01ms!important;scroll-behavior:auto!important}}
  `;

  const fab = el('button', null, root, 'fab');
  fab.type = 'button';
  const fabDot = el('span', null, fab, 'fab-dot pending');
  const fabLabel = el('span', 'Formulário de solicitações BR', fab, 'fab-label');
  fab.title = 'Formulário de solicitações BR';
  fab.setAttribute('aria-label', fab.title);
  fab.setAttribute('aria-haspopup','dialog');
  fabLabel.id = 'tw-forms-launcher-tooltip';
  fabLabel.setAttribute('role','tooltip');
  fab.setAttribute('aria-describedby',fabLabel.id);
  fabDot.setAttribute('aria-hidden','true');
  const formsIcon = document.createElementNS('http://www.w3.org/2000/svg','svg');
  for (const [k,v] of Object.entries({viewBox:'0 0 24 24',width:'21',height:'21',fill:'none',stroke:'currentColor','stroke-width':'1.65','stroke-linecap':'round','stroke-linejoin':'round','aria-hidden':'true'})) formsIcon.setAttribute(k,v);
  for (const d of ['M8 4H6a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V6a2 2 0 0 0-2-2h-2','M9 2h6v4H9z','m7 11 1 1 2-2','M13 11h4','m7 17 1 1 2-2','M13 17h4']) {
    const path = document.createElementNS(formsIcon.namespaceURI,'path');path.setAttribute('d',d);formsIcon.append(path);
  }
  fab.prepend(formsIcon);
  // Stay hidden until the real permalink control is located; no zoom-area fallback.
  fab.setAttribute('data-anchor-missing','');

  const permalinkLauncher = (() => {
    const selector='.bottom.overlay-buttons-container';
    const launcherHost=document.createElement('div');launcherHost.id='tw-forms-inline-launcher';
    launcherHost.style.cssText='display:flex!important;position:relative!important;flex:0 0 auto!important;align-items:center!important;justify-content:center!important;align-self:center!important;margin:4px 0 8px!important;padding:0!important;width:36px!important;height:34px!important;min-height:34px!important;opacity:1!important;visibility:visible!important;';
    const launcherRoot=launcherHost.attachShadow({mode:'open'}),style=document.createElement('style');
    style.textContent=`
    :host{color:#000;font:13px/1.4 system-ui,sans-serif}*{box-sizing:border-box}
    .fab{all:unset;box-sizing:border-box!important;position:relative!important;display:flex!important;align-items:center!important;justify-content:center!important;width:36px!important;height:34px!important;min-width:36px!important;padding:0!important;margin:0!important;border:1.5px solid #000!important;border-radius:9px!important;background:#fff!important;color:#000!important;opacity:1!important;visibility:visible!important;box-shadow:0 1px 4px #0005!important;cursor:pointer;overflow:visible!important}
    .fab:hover{background:#fff!important;box-shadow:0 0 0 2px #0003!important}.fab:focus-visible{outline:2px solid #000;outline-offset:3px}
    .fab>svg{display:block!important;width:22px!important;height:22px!important;fill:none!important;stroke:#000!important;opacity:1!important;visibility:visible!important}
    .fab>svg path{fill:none!important;stroke:#000!important;stroke-width:1.9!important;stroke-linecap:round;stroke-linejoin:round;opacity:1!important;visibility:visible!important}
    .fab-dot{position:absolute;width:7px;height:7px;right:2px;bottom:2px;border:1px solid #000;border-radius:50%;background:#eab308;box-shadow:0 0 0 2px #fff;pointer-events:none}.fab-dot.ok{background:#22c55e}.fab-dot.pending{background:#eab308}.fab-dot.error{background:#ef4444}
    .fab-label{position:absolute;right:calc(100% + 10px);top:50%;transform:translateY(-50%);display:block;width:max-content;max-width:min(270px,calc(100vw - 90px));padding:8px 11px;border-radius:7px;border:1px solid #000;background:#fff;color:#000;font:12px/1.5 system-ui,sans-serif;box-shadow:0 2px 8px #0003;opacity:0;visibility:hidden;pointer-events:none;z-index:100}.fab:hover .fab-label,.fab:focus-visible .fab-label{opacity:1;visibility:visible}
    `;
    launcherRoot.append(style,fab);fab.removeAttribute('data-anchor-missing');fab.removeAttribute('title');
    let container=null,task=null;
    function find(r=document){const d=r.querySelector(selector);if(d)return d;for(const n of r.querySelectorAll('*')){if(n===host||n===launcherHost)continue;if(n.shadowRoot){const m=find(n.shadowRoot);if(m)return m;}}return null;}
    function mount(){task=null;const t=find();if(!t){fab.dataset.positionMode='waiting-for-container';return false;}container=t;if(launcherHost.parentNode!==t)t.prepend(launcherHost);fab.dataset.positionMode='inside-bottom-controls';return true;}
    const observer=new MutationObserver(records=>{if(launcherHost.isConnected&&container?.isConnected&&launcherHost.parentNode===container)return;if(task===null&&records.some(r=>r.addedNodes.length||r.removedNodes.length))task=setTimeout(mount,200);});
    observer.observe(document.body,{subtree:true,childList:true});mount();
    return {refresh:mount,diagnostic:()=>({mode:fab.dataset.positionMode,mounted:launcherHost.isConnected,parent:launcherHost.parentElement?.className||null})};
  })();

  const overlay = el('div', null, root, 'overlay');
  overlay.hidden = true;

  const dialog = el('section', null, overlay, 'dialog');
  dialog.setAttribute('role', 'dialog');
  dialog.setAttribute('aria-modal', 'true');
  dialog.setAttribute('aria-labelledby', 'tw3-title');

  const header = el('header', null, dialog);
  const title = el('h2', 'Solicitações', header);
  title.id = 'tw3-title';

  el('span', 'Comunidade BR · ' + VERSION, header, 'muted');
  el('span', null, header, 'spacer');

  const closeButton = el('button', '✕', header, 'close-x');
  closeButton.setAttribute('aria-label', 'Fechar');

  const scroll = el('div', null, dialog, 'scroll');

  const tabBar = el('div', null, scroll, 'tabbar');
  const tabForm = el('button', 'Solicitações', tabBar, 'tab active');
  const tabMine = el('button', 'Minhas solicitações', tabBar, 'tab');
  const tabTratar = el('button', 'Tratativa', tabBar, 'tab');
  const tabSettings = el('button', 'Conexão', tabBar, 'tab');
  tabForm.type = 'button';
  tabMine.type = 'button';
  tabTratar.type = 'button';
  tabTratar.hidden = true;
  tabSettings.type = 'button';

  let currentTab = 'form';

  const settings = el('section', null, scroll, 'card');
  settings.hidden = true;

  el('h3', 'Conexão com o site ToolboxWaze', settings);
  const connText = el('p', 'Não conectado.', settings, 'muted');
  el('p', 'Para enviar solicitações é preciso estar conectado: você confirma o seu e-mail uma única vez e este navegador passa a usar um token aleatório gerado pelo script. Nenhuma senha, credencial ou cookie do Waze é enviado.', settings, 'muted');

  const settingsRow = el('div', null, settings, 'row');
  const retryButton = el('button', 'Tentar novamente', settingsRow, 'primary');
  const disconnectButton = el('button', 'Desconectar este navegador', settingsRow);
  const analyticsButton = el('button', 'Estatísticas anônimas: desativadas', settingsRow);
  retryButton.hidden = true;

  const status = el('div', null, scroll, 'status');
  status.setAttribute('role', 'status');
  status.setAttribute('aria-live', 'polite');
  status.hidden = true;

  const stepsCard = el('section', null, scroll, 'card steps');
  stepsCard.hidden = true;

  el('h3', 'Como conectar (leva cerca de 1 minuto)', stepsCard);
  const stepsList = el('ol', null, stepsCard);

  const STEPS = [
    ['Informe seu e-mail', 'Usamos o apelido detectado no WME e o seu e-mail para criar (ou localizar) sua conta no ToolboxWaze.'],
    ['Confirme no e-mail', 'Abra a mensagem do ToolboxWaze e clique em “Confirmar e-mail”. O link vale 60 minutos e só funciona uma vez.'],
    ['Volte ao WME', 'O script detecta a confirmação sozinho (ou use “Já confirmei”). Este navegador fica conectado.'],
    ['Escolha o formulário e envie', 'Depois disso você não precisa repetir o processo neste navegador.']
  ];

  const stepItems = STEPS.map(([titleText, description], index) => {
    const item = el('li', null, stepsList);
    el('span', String(index + 1), item, 'num');
    const box = el('div', null, item);
    el('strong', titleText, box);
    el('span', description, box, 'muted');
    return item;
  });

  const why = el('details', null, stepsCard, 'why');
  el('summary', 'Por que isso é necessário?', why);
  el('p', 'O ToolboxWaze precisa saber quem enviou cada solicitação para que os responsáveis possam responder e para evitar spam e abuso. O script não consegue provar quem você é no Waze, por isso confirmamos o seu e-mail uma única vez. Nenhuma senha nem cookie do Waze é enviado; o token fica guardado só neste navegador.', why);

  const registerCard = el('section', null, scroll, 'card');
  registerCard.hidden = true;

  el('h3', 'Passo 1 de 4 · Informe seu e-mail', registerCard);
  el('p', 'Se você ainda não tem conta no ToolboxWaze, ela é criada automaticamente. Em seguida enviaremos um link para confirmar que o e-mail é seu.', registerCard, 'muted');

  const nickField = el('div', null, registerCard, 'field');
  const nickLabel = el('label', 'Apelido no WME', nickField);
  const nickInput = el('input', null, nickField);
  nickInput.id = 'tw4-nick';
  nickLabel.htmlFor = 'tw4-nick';
  nickInput.maxLength = 60;
  nickInput.autocomplete = 'off';

  const nickHint = el('small', '', nickField);
  const nickError = el('div', '', nickField, 'error-text');
  nickError.setAttribute('role', 'alert');

  const mailField = el('div', null, registerCard, 'field');
  const mailLabel = el('label', 'E-mail', mailField);
  const mailInput = el('input', null, mailField);
  mailInput.id = 'tw4-email';
  mailLabel.htmlFor = 'tw4-email';
  mailInput.type = 'email';
  mailInput.autocomplete = 'email';
  mailInput.maxLength = 180;

  const mailError = el('div', '', mailField, 'error-text');
  mailError.setAttribute('role', 'alert');

  const nameField = el('div', null, registerCard, 'field');
  const nameLabel = el('label', 'Nome (opcional)', nameField);
  const nameInput = el('input', null, nameField);
  nameInput.id = 'tw4-name';
  nameLabel.htmlFor = 'tw4-name';
  nameInput.maxLength = 120;
  nameInput.autocomplete = 'name';

  const consent = el('label', null, registerCard, 'choice');
  const consentBox = el('input', null, consent);
  consentBox.type = 'checkbox';
  el('span', 'Concordo em enviar meu e-mail, meu apelido do WME e os dados das solicitações ao ToolboxWaze.', consent);

  const registerRow = el('div', null, registerCard, 'row');
  registerRow.style.marginTop = '12px';
  const registerButton = el('button', 'Conectar', registerRow, 'primary');

  const waitCard = el('section', null, scroll, 'card');
  waitCard.hidden = true;

  el('h3', 'Passo 2 de 4 · Confirme seu e-mail', waitCard);
  const waitText = el('p', '', waitCard);
  el('p', 'O link vale por 60 minutos. Depois de confirmar, o script detecta sozinho (ou use “Já confirmei”). Não chegou? Olhe a caixa de spam ou use “Reenviar e-mail” (1 vez a cada 5 minutos).', waitCard, 'muted');

  const waitRow = el('div', null, waitCard, 'row');
  const verifyButton = el('button', 'Já confirmei', waitRow, 'primary');
  const resendButton = el('button', 'Reenviar e-mail', waitRow);
  const changeButton = el('button', 'Usar outro e-mail', waitRow);

  const mineCard = el('section', null, scroll, 'card tw-requests');
  mineCard.hidden = true;
  const mineList = el('div', null, mineCard);

  const detailCard = el('section', null, scroll, 'card tw-detail');
  detailCard.hidden = true;
  const detailHead = el('div', null, detailCard, 'detail-head');
  const detailBack = el('button', '← Voltar', detailHead, 'back');
  detailBack.type = 'button';
  detailBack.onclick = () => showMineList();
  const detailTitle = el('h3', 'Minhas solicitações', detailHead);
  const detailBody = el('div', null, detailCard, 'tw-detail-body');

  const tratarCard = el('section', null, scroll, 'card tw-requests tw-tratar');
  tratarCard.hidden = true;
  const tratarList = el('div', null, tratarCard);

  const tratarDetail = el('section', null, scroll, 'card tw-detail tw-tratar-detail');
  tratarDetail.hidden = true;
  const tratarDetailHead = el('div', null, tratarDetail, 'detail-head');
  const tratarBack = el('button', '← Voltar à fila', tratarDetailHead, 'back');
  tratarBack.type = 'button';
  const tratarDetailTitle = el('h3', 'Tratativa', tratarDetailHead);
  const tratarDetailBody = el('div', null, tratarDetail, 'tw-detail-body');

  const pendingBox = el('div', null, scroll, 'card');
  pendingBox.hidden = true;
  el('p', 'Há um envio sem resultado confirmado. Consulte antes de enviar novamente.', pendingBox);
  const checkButton = el('button', 'Consultar resultado do envio', pendingBox);

  const layout = el('div', null, scroll, 'layout');
  const side = el('aside', null, layout, 'side');
  const main = el('div', null, layout);

  const account = el('div', null, side, 'card');
  el('h3', 'Sua conexão', account);
  const accountText = el('p', 'Desconectado', account, 'muted');
  const accountStatus = el('p', '—', account, 'muted');
  el('small', 'Telemetria de uso ativa: eventos e tempos enviados ao projeto e ao GA4 configurado' + (GA_SEND_LOCATION ? ', incluindo a cidade da área que você está editando.' : '.'), account);
  const accountDisconnect = el('button', 'Desconectar este navegador', account);
  accountDisconnect.type = 'button';
  accountDisconnect.hidden = true;
  accountDisconnect.style.marginTop = '10px';

  const contextBox = el('section', null, side, 'card green');
  el('h3', 'Contexto do WME', contextBox);
  const summary = el('pre', 'Aguardando SDK…', contextBox);

  const contextRow = el('div', null, contextBox, 'row');
  contextRow.style.marginTop = '12px';
  const refresh = el('button', 'Atualizar', contextRow);
  const copyButton = el('button', 'Copiar', contextRow);
  const contextNotice = el('p', 'O bloqueio do objeto não é o nível do editor.', contextBox, 'muted');

  const typeCard = el('section', null, main, 'card');
  el('h3', '1. Escolha a solicitação', typeCard);
  const typeList = el('select', null, typeCard, 'types');
  typeList.setAttribute('aria-label', 'Escolher tipo de solicitação');

  const typePlaceholder = el('option', 'Escolher solicitação…', typeList);
  typePlaceholder.value = '';

  const formCard = el('section', null, main, 'card');
  const formTitle = el('h3', '2. Dados da solicitação', formCard);
  const formDescription = el('p', 'Conecte para carregar os formulários disponíveis.', formCard, 'muted');
  const fieldArea = el('div', null, formCard);

  const footer = el('footer', null, dialog);
  const draftNote = el('small', 'Rascunho local por formulário', footer);
  el('span', null, footer, 'spacer');
  const footerClose = el('button', 'Fechar', footer, 'footer-close');
  const clearButton = el('button', 'Limpar rascunho', footer);
  const sendButton = el('button', 'Enviar solicitação', footer, 'primary');
  sendButton.disabled = true;

  const previews = new Set();

  function confirmDialog(title, message, confirmLabel = 'Confirmar') {
    return new Promise(resolve => {
      const box = el('div', null, root, 'confirm-overlay');
      const card = el('div', null, box, 'confirm-box');

      el('h3', title, card);
      el('p', message, card);

      const actions = el('div', null, card, 'row');
      const cancel = el('button', 'Cancelar', actions);
      const ok = el('button', confirmLabel, actions, 'primary');

      const finish = value => {
        box.remove();
        resolve(value);
      };

      cancel.onclick = () => finish(false);
      ok.onclick = () => finish(true);
      box.onclick = event => {
        if (event.target === box) finish(false);
      };

      ok.focus();
    });
  }

  function notice(text, type = '') {
    status.textContent = text;
    status.className = 'status ' + (type || (text ? 'info' : ''));
    status.hidden = !text;
  }

  function updateAnalyticsButton() {
    analyticsButton.textContent = 'Telemetria de uso ativa';
    analyticsButton.disabled = true;
    analyticsButton.title = 'Eventos de uso e tempos são enviados ao servidor do projeto e ao GA4 configurado' + (GA_SEND_LOCATION ? ', com a cidade da área em edição' : '') + '. Não inclua dados pessoais nos eventos.';
  }

  function showTab(tab) {
    if (tab === 'tratar' && !canTratar()) tab = 'form';

    currentTab = tab;

    tabForm.classList.toggle('active', tab === 'form');
    tabMine.classList.toggle('active', tab === 'mine');
    tabTratar.classList.toggle('active', tab === 'tratar');
    tabSettings.classList.toggle('active', tab === 'settings');

    applyView();
  }

  function applyView() {
    const isForm = currentTab === 'form';
    const isMine = currentTab === 'mine';
    const isSettings = currentTab === 'settings';
    const isTratar = currentTab === 'tratar' && canTratar();

    mineCard.hidden = !isMine;
    detailCard.hidden = true;
    tratarCard.hidden = !isTratar;
    tratarDetail.hidden = true;

    if (isTratar) {
      tratarDetailId = null;
      clearTratarUrls();
      if (!tratarUi) startTratar();
    } else if (tratarDetailId !== null) {
      tratarDetailId = null;
      clearTratarUrls();
    }
    layout.hidden = !isForm || conn !== 'ativo';
    pendingBox.hidden = !isForm || !unresolved || conn !== 'ativo';

    settings.hidden = conn === 'ativo' || (!isSettings && conn !== 'erro');
    stepsCard.hidden = !(isSettings && (conn === 'registro' || conn === 'pendente'));
    registerCard.hidden = !(isSettings && conn === 'registro');
    waitCard.hidden = !(isSettings && conn === 'pendente');

    if (isMine && !mineList.children.length) {
      renderMine();
    }

    syncSteps();
    updateBusy();
  }

  const submissionCooldowns = new Map();
  let cooldownTick = null;
  function cooldownKey() {
    return identity && definition ? String(identity.id) + ':' + definition.slug : '';
  }
  function cooldownRemaining() {
    return Math.max(0, Math.ceil(((submissionCooldowns.get(cooldownKey()) || 0) - Date.now()) / 1000));
  }
  function refreshCooldownTimer() {
    clearTimeout(cooldownTick);
    cooldownTick = null;
    if (modalOpen && !document.hidden && cooldownRemaining() > 0) {
      cooldownTick = setTimeout(() => { updateBusy(); }, 1000);
    }
  }
  function applySubmissionCooldown(data) {
    const seconds = Number(data?.aguardarSegundos);
    const serverDate = Date.parse(data?.proximoEnvioEm || '');
    const deadline = Number.isFinite(seconds) && seconds > 0
      ? Date.now() + seconds * 1000
      : serverDate;
    const key = cooldownKey();
    if (key && Number.isFinite(deadline) && deadline > Date.now()) {
      submissionCooldowns.set(key, deadline);
    }
  }

  function updateBusy() {
    const sendDisabled = cooldownRemaining() > 0 || busy || conn !== 'ativo' || !identity || !definition || !definition.campos?.length || Boolean(unresolved);

    sendButton.disabled = sendDisabled;
    refreshCooldownTimer();
    sendButton.classList.toggle('sending', busy);
    sendButton.replaceChildren();
    if (busy) el('span', null, sendButton, 'spinner');
    const remaining = cooldownRemaining();
    const countdown = String(Math.floor(remaining / 60)).padStart(2, '0') + ':' + String(remaining % 60).padStart(2, '0');
    sendButton.append(document.createTextNode(busy ? 'Processando…' : remaining > 0 ? 'Enviar novamente em ' + countdown : 'Enviar solicitação'));

    sendButton.title = !identity || conn !== 'ativo'
      ? 'Conecte-se para enviar uma solicitação.'
      : !definition || !definition.campos?.length
        ? 'Escolha um formulário.'
        : unresolved
          ? 'Consulte o envio pendente antes de enviar novamente.'
          : '';

    fabDot.className = 'fab-dot ' + ({
      ativo: 'ok',
      pendente: 'pending',
      carregando: 'pending',
      registro: 'error',
      erro: 'error'
    }[conn] || 'pending');
    registerButton.disabled = busy;
    verifyButton.disabled = busy;
    resendButton.disabled = busy;
    changeButton.disabled = busy;
    disconnectButton.disabled = busy;
    retryButton.disabled = busy;
    clearButton.disabled = busy;
    refresh.disabled = busy;
    pendingBox.hidden = currentTab !== 'form' || !unresolved || conn !== 'ativo';
    accountDisconnect.disabled = busy;
    clearButton.hidden = currentTab !== 'form' || conn !== 'ativo';
    sendButton.hidden = currentTab !== 'form' || conn !== 'ativo';
    draftNote.hidden = currentTab !== 'form' || conn !== 'ativo';
  }

  function nonJsonMessage(response, contentType, path) {
    const finalUrl = String(response.finalUrl || '');
    const body = String(response.responseText || '');
    const snippet = body
      .replace(/<script[\s\S]*?<\/script>|<style[\s\S]*?<\/style>/gi, ' ')
      .replace(/<[^>]+>/g, ' ')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 160);

    warn('Resposta não-JSON', {
      path,
      status: response.status,
      finalUrl,
      contentType,
      trecho: snippet
    });

    if (/\/login(?:[/?#]|$)/.test(finalUrl)) {
      return 'O servidor redirecionou ' + path + ' para a tela de login. A rota /api/wme não está liberada no servidor: confira config/packages/security.yaml, o WmeDeviceAuthenticator em services.yaml e rode cache:clear.';
    }

    if (/html/i.test(contentType) || /^\s*</.test(body)) {
      return 'O servidor devolveu uma página HTML (HTTP ' + response.status + ') em vez de JSON em ' + path + (snippet ? '. Trecho: “' + snippet + '”' : '') + '. Detalhes no console (F12).';
    }

    return 'Resposta inesperada (HTTP ' + response.status + ') em ' + path + '. Detalhes no console (F12).';
  }

  function shouldTrackApiTiming(path) {
    return /^\/(bootstrap|formularios\/|solicitacoes(\/|$)|duplicatas|envios\/)/.test(path);
  }

  function api(method, path, body) {
    const credential = token;

    return new Promise((resolve, reject) => {
      const start = performance.now();

      if (DEBUG_HTTP) log('HTTP', method, path);

      const multipart = body instanceof FormData;

      GM_xmlhttpRequest({
        method,
        url: API + path,
        anonymous: true,
        timeout: 25000,
        headers: {
          Accept: 'application/json',
          'X-API-TOKEN': credential,
          ...(body && !multipart ? { 'Content-Type': 'application/json' } : {})
        },
        data: body ? (multipart ? body : JSON.stringify(body)) : undefined,
        onload: (response) => {
          if (response.status >= 400) {
            const hideToken = value => {
              let text = String(value ?? '');

              if (credential) {
                text = text.split(credential).join('[TOKEN REMOVIDO]');
              }

              return text;
            };

            const contentType = (
              /content-type:\s*([^\r\n]+)/i.exec(response.responseHeaders || '') || []
            )[1] || '(não informado)';

            console.group('[ToolboxWaze DIAGNOSTICO-V1] HTTP ' + response.status);

            console.error('Método:', method);
            console.error('URL enviada:', hideToken(API + path));
            console.error('URL final:', hideToken(response.finalUrl || API + path));
            console.error('Content-Type:', contentType);
            console.error('Resposta do servidor:', hideToken(response.responseText).slice(0, 8000));

            console.groupEnd();
          }

          const duration = Math.round(performance.now() - start);

          if (DEBUG_HTTP) log('HTTP', response.status, path, duration + 'ms');

          if (shouldTrackApiTiming(path)) {
            trackTiming('api_request', duration, {
              endpoint: path.split('?')[0],
              method,
              http_status: response.status
            });
          }

          let data = null;
          try {
            data = JSON.parse(response.responseText);
          } catch {}

          const contentType = (/content-type:\s*([^\r\n;]+)/i.exec(response.responseHeaders || '') || [])[1]?.trim() || '';

          if (response.status < 200 || response.status >= 300) {
            trackEvent('api_error', {
              endpoint: path.split('?')[0],
              method,
              http_status: response.status,
              error_code: data?.codigo || ''
            });

            const error = new Error(
              data?.message ||
              data?.error ||
              (data && typeof data === 'object' ? 'HTTP ' + response.status : nonJsonMessage(response, contentType, path))
            );

            error.status = response.status;
            error.codigo = data?.codigo || '';
            error.errors = data?.errors || {};
            error.data = data || {};
            if (error.codigo === 'intervalo_envio') {
              applySubmissionCooldown(error.data);
              updateBusy();
            }

            reject(error);
            return;
          }

          if (!data || typeof data !== 'object') {
            const error = new Error(nonJsonMessage(response, contentType, path));
            error.uncertain = true;
            error.status = response.status;

            reject(error);
            return;
          }

          resolve(data);
        },
        onerror: () => reject(Object.assign(new Error('Falha de rede. O servidor pode ter recebido o envio.'), { uncertain: true })),
        ontimeout: () => reject(Object.assign(new Error('Tempo esgotado. Consulte o resultado antes de reenviar.'), { uncertain: true }))
      });
    });
  }

  function getUserState() {
    try {
      const info = sdk?.State?.getUserInfo?.();

      return info?.stateCode || info?.regionCode || info?.state || info?.region || null;
    } catch {
      return null;
    }
  }

  function selection() {
    try {
      const selected = sdk?.Editing?.getSelection?.();

      if (selected && Array.isArray(selected.ids)) {
        return selected.ids.map(id => ({
          id: String(id),
          type: String(selected.objectType).toLowerCase()
        }));
      }
    } catch (error) {
      warn('Seleção:', error.message);
    }

    return [];
  }

  function collect() {
    const selected = selection();

    const objects = selected.slice(0, 50).map(item => {
      const object = { ...item };

      try {
        const wmeObject = item.type === 'segment'
          ? sdk.DataModel.Segments.getById({ segmentId: Number(item.id) })
          : item.type === 'venue'
            ? sdk.DataModel.Venues.getById({ venueId: item.id })
            : null;

        if (wmeObject) {
          object.name = wmeObject.name || null;
          object.roadType = wmeObject.roadType ?? null;
          object.lockLevel = Number.isFinite(wmeObject.lockLevel) ? wmeObject.lockLevel : null;

          if (wmeObject.primaryStreetId != null) {
            object.streetName = sdk.DataModel.Streets.getById({ streetId: wmeObject.primaryStreetId })?.name || null;
          }
        }
      } catch (error) {
        warn('Leitura parcial:', item.id, error.message);
      }

      return object;
    });

    let center = null;
    let zoom = null;

    try {
      center = sdk.Map.getMapCenter();
      zoom = sdk.Map.getZoomLevel();
    } catch {}

    const url = new URL(location.href);
    url.hash = '';

    ['tab', 's', 'marker', 'segments', 'venues'].forEach(key => url.searchParams.delete(key));

    if (Number.isFinite(center?.lat) && Number.isFinite(center?.lon)) {
      url.searchParams.set('lat', center.lat);
      url.searchParams.set('lon', center.lon);
    }

    if (Number.isFinite(zoom)) {
      url.searchParams.delete('zoom');
      url.searchParams.set('zoomLevel', zoom);
    }

    for (const [type, key] of [['segment', 'segments'], ['venue', 'venues']]) {
      const ids = objects.filter(object => object.type === type).map(object => object.id);

      if (ids.length) {
        url.searchParams.set(key, ids.join(','));
      }
    }

    return {
      capturadoEm: new Date().toISOString(),
      permalink: url.href,
      center,
      zoom,
      totalSelecionados: selected.length,
      objetos: objects
    };
  }

  function summarize() {
    if (!context) return '📍 SDK ainda indisponível. Você pode preencher os campos manualmente.';

    const segmentCount = context.objetos.filter(object => object.type === 'segment').length;
    const venueCount = context.objetos.filter(object => object.type === 'venue').length;

    return [
      '📍 Posição: ' + (
        Number.isFinite(context.center?.lat) && Number.isFinite(context.center?.lon)
          ? context.center.lat.toFixed(5) + ', ' + context.center.lon.toFixed(5)
          : 'indisponível'
      ),
      '🔍 Zoom: ' + (context.zoom ?? 'indisponível'),
      '🛣️ Segmentos: ' + segmentCount,
      '🏢 POIs: ' + venueCount,
      context.totalSelecionados > 50 ? '⚠️ Contexto limitado a 50 objetos.' : '',
      '🕒 Capturado às ' + new Date(context.capturadoEm).toLocaleTimeString()
    ].filter(Boolean).join('\n');
  }

  function capture() {
    if (!modalOpen) return;

    if (!sdk) {
      notice('SDK ainda não disponível.', 'error');
      return;
    }

    context = collect();
    summary.textContent = summarize();
    contextNotice.textContent = 'Contexto atualizado. Bloqueio do objeto não é nível do editor.';

    if (definition) {
      prefill();
      renderFields();
      scheduleSave();
    }
  }

  function source(path) {
    if (path === 'wme.permalink') return context?.permalink;
    if (path === 'wme.segmentIds') return context?.objetos.filter(object => object.type === 'segment').map(object => object.id).join(',');
    if (path === 'wme.venueName') return context?.objetos.find(object => object.type === 'venue')?.name;
    if (path === 'wme.objectLockLevel') return context?.objetos.length === 1 ? context.objetos[0].lockLevel : null;
    if (path === 'account.wazeNickname') return identity?.wazeNickname;
    if (path === 'wme.userState') return getUserState();

    return null;
  }

  function permalinkCheck(text, field) {
    const minimumZoom = field.zoomMinimo || 15;
    let url;

    try {
      url = new URL(text);
    } catch {
      return { ok: false, msg: 'Cole um link completo do WME (começa com https://www.waze.com/…/editor).' };
    }

    if (
      !['https:', 'http:'].includes(url.protocol) ||
      !['www.waze.com', 'beta.waze.com', 'waze.com'].includes(url.hostname) ||
      !/^\/(?:[a-zA-Z-]+\/)?editor\/?$/.test(url.pathname)
    ) {
      return { ok: false, msg: 'O link precisa ser um permalink do Waze Map Editor.' };
    }

    const lat = Number(url.searchParams.get('lat'));
    const lon = Number(url.searchParams.get('lon'));

    if (
      !url.searchParams.has('lat') ||
      !url.searchParams.has('lon') ||
      !Number.isFinite(lat) ||
      !Number.isFinite(lon) ||
      Math.abs(lat) > 90 ||
      Math.abs(lon) > 180
    ) {
      return { ok: false, msg: 'O link não tem coordenadas (lat/lon). Use “Usar posição atual do mapa”.' };
    }

    const rawZoom = url.searchParams.get('zoomLevel') ?? url.searchParams.get('zoom');
    const zoom = Number(rawZoom);

    if (rawZoom == null || rawZoom === '' || !Number.isFinite(zoom)) {
      return { ok: false, msg: 'O link não informa o zoom. Use “Usar posição atual do mapa”.' };
    }

    if (zoom < minimumZoom) {
      return { ok: false, msg: 'Zoom ' + zoom + ' é menor que o mínimo (' + minimumZoom + '). Aproxime o mapa para enxergar os pontos com detalhe e gere o link de novo.' };
    }

    return { ok: true, msg: 'Link válido · zoom ' + zoom + ' · ' + lat.toFixed(5) + ', ' + lon.toFixed(5) };
  }

  function prefill() {
    for (const field of definition.campos) {
      if (field.preenchimento && (answers[field.chave] == null || answers[field.chave] === '')) {
        const value = source(field.preenchimento.origem);

        if (value == null) continue;

        if (field.validacao === 'permalink' && !permalinkCheck(String(value), field).ok) continue;

        answers[field.chave] = value;
      }
    }
  }

  // Variantes (vindas do servidor): trocam rotulo/ajuda/limites conforme outra resposta.
  // O servidor aplica os mesmos limites no envio; aqui e so o espelho na tela.
  function fieldView(field) {
    if (!Array.isArray(field.variantes) || !field.variantes.length) return field;

    let view = field;

    for (const variant of field.variantes) {
      const matches = Object.entries(variant.quando || {}).every(([key, expected]) =>
        Array.isArray(expected) ? expected.includes(answers[key]) : answers[key] === expected
      );

      if (!matches) continue;

      view = { ...view };

      for (const prop of ['label', 'placeholder', 'ajuda', 'min', 'max', 'minLength', 'maxLength']) {
        if (Object.hasOwn(variant, prop)) view[prop] = variant[prop];
      }
    }

    return view;
  }

  function visible(field, visited = new Set()) {
    if (visited.has(field.chave)) return false;

    visited.add(field.chave);

    return !field.mostrarSe || Object.entries(field.mostrarSe).every(([key, value]) => {
      const dependency = definition.campos.find(item => item.chave === key);

      return Boolean(dependency) &&
        visible(dependency, new Set(visited)) &&
        (Array.isArray(value) ? value.includes(answers[key]) : answers[key] === value);
    });
  }

  // Libera as URLs de pré-visualização (blobs de imagem) da memória.
  function revokePreviews() {
    for (const url of previews) URL.revokeObjectURL(url);
    previews.clear();
  }

  function fieldError(key, text) {
    const box = Array.from(fieldArea.children).find(node => node.dataset.key === key);

    if (!box) return;

    const error = box.querySelector('.error-text');
    error.textContent = text;

    box.querySelectorAll('input,textarea,select').forEach(node => {
      node.classList.add('bad');
      node.setAttribute('aria-invalid', 'true');
    });
  }

  function renderFields() {
    revokePreviews();
    fieldArea.replaceChildren();

    if (!definition) return;

    for (const baseField of definition.campos) {
      const field = fieldView(baseField);

      if (!visible(field)) continue;

      const box = el('div', null, fieldArea, 'field');
      box.dataset.key = field.chave;

      const id = 'tw3-field-' + field.chave;
      const label = el('label', field.label + (field.obrigatorio ? ' *' : ''), box);
      label.htmlFor = id;

      const value = answers[field.chave];
      let input;

      const changed = newValue => {
        answers[field.chave] = newValue;
        dirty = true;
        scheduleSave();
        liveValidate(field.chave);

        if (definition.campos.some(item =>
          (item.mostrarSe && Object.hasOwn(item.mostrarSe, field.chave)) ||
          (item.variantes || []).some(variant => Object.hasOwn(variant.quando || {}, field.chave))
        )) {
          renderFields();
        }
      };

      if (field.tipo === 'radio') {
        const group = el('div', null, box, 'choices');
        group.setAttribute('role', 'radiogroup');
        group.setAttribute('aria-label', field.label);

        for (const option of field.opcoes || []) {
          const choice = el('label', null, group, 'choice');
          const radio = el('input', null, choice);

          radio.type = 'radio';
          radio.name = id;
          radio.value = option.value;
          radio.checked = value === option.value;

          el('span', option.label, choice);
          radio.onchange = () => changed(option.value);
        }
      } else if (field.tipo === 'checkbox') {
        input = el('input', null, box);
        input.type = 'checkbox';
        input.checked = value === true;
        input.onchange = () => changed(input.checked);
      } else if (field.tipo === 'select') {
        input = el('select', null, box);

        const empty = el('option', 'Escolher', input);
        empty.value = '';

        for (const option of field.opcoes || []) {
          const optionNode = el('option', option.label, input);
          optionNode.value = option.value;
        }

        input.value = value ?? '';
        input.onchange = () => changed(input.value);
      } else if (field.tipo === 'file') {
        input = el('input', null, box);
        input.type = 'file';
        input.multiple = (field.maxArquivos || 1) > 1;
        input.accept = (field.mimeTypes || ['image/jpeg', 'image/png', 'image/webp']).join(',');

        input.onchange = () => {
          files[field.chave] = Array.from(input.files || []);
          dirty = true;
          renderFields();
        };

        el('small', 'Dica: cole um print com Ctrl+V.', box, 'hint');

        const list = el('div', null, box, 'preview');

        for (const [index, file] of (files[field.chave] || []).entries()) {
          const figure = el('figure', null, list);

          if (['image/jpeg', 'image/png', 'image/webp', 'image/gif'].includes(file.type)) {
            const image = el('img', null, figure);
            const objectUrl = URL.createObjectURL(file);

            previews.add(objectUrl);
            image.src = objectUrl;
            image.alt = file.name;
          }

          el('small', file.name + ' · ' + Math.ceil(file.size / 1024) + ' KB', figure);

          const remove = el('button', 'Remover', figure);
          remove.onclick = () => {
            files[field.chave].splice(index, 1);
            renderFields();
          };
        }
      } else if (['text', 'textarea', 'number', 'email', 'url', 'date'].includes(field.tipo)) {
        input = el(field.tipo === 'textarea' ? 'textarea' : 'input', null, box);

        if (field.tipo !== 'textarea') input.type = field.tipo;

        input.value = value ?? '';

        if (field.placeholder) input.placeholder = field.placeholder;
        if (field.maxLength) input.maxLength = field.maxLength;
        if (field.min != null) input.min = field.min;
        if (field.max != null) input.max = field.max;

        let counter = null;

        if (field.tipo === 'textarea') {
          counter = el('small', String(input.value.length) + ' caracteres', box);
        }

        input.oninput = () => {
          changed(input.value);

          if (counter) {
            counter.textContent = input.value.length + (field.maxLength ? ' / ' + field.maxLength : '') + ' caracteres';
          }
        };
      } else {
        el('p', 'Tipo não suportado: ' + field.tipo + '. Atualize o userscript.', box, 'error-text');
      }

      if (input) {
        input.id = id;
        input.setAttribute('aria-describedby', id + '-error');
      }

      if (field.ajuda) el('p', field.ajuda, box, 'muted');

      if (field.validacao === 'permalink' && input && field.tipo !== 'file') {
        const hint = el('div', '', box, 'hint');

        const updateHint = () => {
          const text = String(answers[field.chave] ?? '').trim();

          if (!text) {
            hint.textContent = 'Exigido: link do WME com zoom ≥ ' + (field.zoomMinimo || 15) + '. A detecção automática usa o segmento selecionado; para áreas maiores, como imagem de satélite, usa a área visível do WME quando o script está aberto.';
            hint.className = 'hint';
            return;
          }

          const check = permalinkCheck(text, field);
          hint.textContent = (check.ok ? '✓ ' : '✗ ') + check.msg;
          hint.className = 'hint ' + (check.ok ? 'ok' : 'bad');
        };

        updateHint();
        input.addEventListener('input', updateHint);
      }

      if (field.preenchimento) {
        const isLink = field.preenchimento.origem === 'wme.permalink';
        const captureButton = el('button', isLink ? 'Usar posição atual do mapa' : 'Preencher do WME / conta', box);
        captureButton.type = 'button';

        captureButton.onclick = () => {
          if (isLink) {
            if (!sdk) {
              notice('SDK do WME indisponível. Cole o permalink manualmente.', 'error');
              return;
            }

            context = collect();
            summary.textContent = summarize();

            if (!context.totalSelecionados) {
              notice('Nenhum segmento selecionado. Para solicitações de segmento, selecione o trecho no WME; para áreas maiores, será usada a área visível do mapa.', 'info');
            }

            const minimumZoom = field.zoomMinimo || 15;

            if (!(Number.isFinite(context.zoom) && context.zoom >= minimumZoom)) {
              notice('Zoom atual: ' + (context.zoom ?? 'desconhecido') + '. Aproxime o mapa até o zoom ' + minimumZoom + ' ou mais e clique de novo.', 'error');
              return;
            }

            const check = permalinkCheck(context.permalink, field);

            if (!check.ok) {
              notice(check.msg, 'error');
              return;
            }

            changed(context.permalink);
            renderFields();
            notice('Permalink atualizado com a posição atual (zoom ' + context.zoom + ').', 'success');

            return;
          }

          const value = source(field.preenchimento.origem);

          if (value != null) {
            changed(value);
            renderFields();
          } else {
            notice('Dado indisponível para este campo. Preencha manualmente.', 'error');
          }
        };
      }

      const error = el('div', '', box, 'error-text');
      error.id = id + '-error';
      error.setAttribute('role', 'alert');
    }

    updateBusy();
  }

  function validate(silent = false) {
    const errors = {};
    const allowed = ['text', 'textarea', 'number', 'email', 'url', 'date', 'select', 'radio', 'checkbox', 'file'];

    for (const baseField of definition.campos) {
      const field = fieldView(baseField);

      if (!visible(field)) continue;

      const value = answers[field.chave];
      const text = String(value ?? '').trim();
      let error = '';

      if (!allowed.includes(field.tipo)) {
        error = 'Tipo de campo não suportado.';
      } else if (field.tipo === 'file') {
        const list = files[field.chave] || [];

        if (field.obrigatorio && !list.length) {
          error = 'Anexe um arquivo.';
        } else if (list.length > (field.maxArquivos || 1)) {
          error = 'Quantidade de arquivos excedida.';
        } else if (list.some(file => file.size > (field.maxBytes || 1048576))) {
          error = 'Arquivo maior que o permitido.';
        } else if (list.some(file => !(field.mimeTypes || ['image/jpeg', 'image/png', 'image/webp']).includes(file.type))) {
          error = 'Formato de arquivo não permitido.';
        }
      } else if (field.obrigatorio && (field.tipo === 'checkbox' ? value !== true : !text)) {
        error = 'Campo obrigatório.';
      } else if (text && field.minLength && text.length < field.minLength) {
        error = 'Mínimo de ' + field.minLength + ' caracteres.';
      } else if (text && field.maxLength && text.length > field.maxLength) {
        error = 'Máximo de ' + field.maxLength + ' caracteres.';
      } else if (
        field.tipo === 'number' &&
        text &&
        (
          !Number.isFinite(Number(value)) ||
          (field.inteiro && !Number.isInteger(Number(value))) ||
          (field.min != null && Number(value) < field.min) ||
          (field.max != null && Number(value) > field.max)
        )
      ) {
        error = 'Número fora dos limites permitidos.';
      } else if (['select', 'radio'].includes(field.tipo) && text && !(field.opcoes || []).some(option => option.value === value)) {
        error = 'Opção inválida.';
      } else if (field.valorObrigatorio !== undefined && value !== field.valorObrigatorio) {
        error = 'Confirmação necessária.';
      } else if (field.tipo === 'email' && text && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(text)) {
        error = 'E-mail inválido.';
      } else if (field.tipo === 'url' && text) {
        try {
          const url = new URL(text);

          if (!['http:', 'https:'].includes(url.protocol)) {
            throw new Error();
          }
        } catch {
          error = 'URL inválida.';
        }
      }

      if (!error && text && field.validacao === 'permalink') {
        const check = permalinkCheck(text, field);

        if (!check.ok) {
          error = check.msg;
        }
      }

      if (!error && text && field.validacao === 'wkt' && !/^(POLYGON|LINESTRING)\s*\(/i.test(text)) {
        error = 'Use uma geometria WKT válida, por exemplo POLYGON((...)) ou LINESTRING(...).';
      }

      if (error) {
        errors[field.chave] = error;
      }
    }

    if (!silent && Object.keys(errors).length) {
      trackEvent('form_validation_error', {
        form_slug: definition?.slug || '',
        error_count: Object.keys(errors).length
      });
    }

    return errors;
  }

  function liveValidate(key) {
    if (!definition) return;

    const errors = validate(true);
    const box = Array.from(fieldArea.children).find(node => node.dataset.key === key);

    if (!box) return;

    const error = box.querySelector('.error-text');
    const message = errors[key] || '';

    error.textContent = message;
    box.querySelectorAll('input,textarea,select').forEach(node => {
      node.classList.toggle('bad', Boolean(message));
      node.setAttribute('aria-invalid', message ? 'true' : 'false');
    });
  }

  async function draftKey() {
    return 'tw3_draft_' + String(identity.id) + '_' + definition.slug;
  }

  // Rascunho vazio não ocupa espaço: em vez de gravar um estado sem conteúdo, apaga a chave.
  function hasDraftContent(data) {
    return Object.values(data || {}).some(value => value !== '' && value != null && value !== false);
  }

  function scheduleSave() {
    if (restoring || !identity || !definition) return;

    clearTimeout(saveTimer);

    const key = 'tw3_draft_' + String(identity.id) + '_' + definition.slug;
    const keep = hasDraftContent(answers);
    const snapshot = keep
      ? { answers: structuredClone(answers), context, updatedAt: Date.now() }
      : null;

    saveTimer = setTimeout(() => {
      (keep ? store.set(key, snapshot) : store.del(key))
        .then(() => {
          draftNote.textContent = keep
            ? 'Rascunho salvo · ' + new Date().toLocaleTimeString()
            : 'Rascunho local por formulário';
        })
        .catch(() => {
          draftNote.textContent = 'Falha ao salvar rascunho';
        });
    }, 350);
  }

  // Remove do armazenamento persistente rascunhos vencidos e o excesso do mapa de "já notificados".
  async function purgeStaleStorage() {
    const now = Date.now();

    for (const key of await store.keys()) {
      if (typeof key !== 'string' || !key.startsWith('tw3_draft_')) continue;

      const saved = await store.get(key, null);

      if (!saved || !Number.isFinite(saved.updatedAt) || now - saved.updatedAt >= DRAFT_TTL_MS) {
        await store.del(key);
      }
    }
  }

  async function choose(slug) {
    if (busy || unresolved) return;

    if (dirty) scheduleSave();

    const serial = ++loadSerial;
    sendButton.disabled = true;
    notice('Carregando formulário…');

    try {
      const data = await api('GET', '/formularios/' + encodeURIComponent(slug));

      if (serial !== loadSerial) return;

      if (
        data.slug !== slug ||
        !Array.isArray(data.campos) ||
        new Set(data.campos.map(field => field.chave)).size !== data.campos.length ||
        data.campos.some(field => !/^[-a-zA-Z0-9_]+$/.test(field.chave))
      ) {
        throw new Error('Definição de formulário inválida.');
      }

      definition = data;
      restoring = true;
      answers = {};
      files = {};

      trackEvent('form_selected', {
        form_slug: data.slug,
        form_version: data.versao || '',
        field_count: data.campos.length
      });

      const saved = await store.get(await draftKey());

      if (saved && Date.now() - saved.updatedAt < DRAFT_TTL_MS) {
        answers = saved.answers || {};

        if (saved.context) {
          context = saved.context;
        }
      } else if (saved) {
        // Rascunho vencido: apaga em vez de deixar ocupando o armazenamento.
        store.del(await draftKey()).catch(() => {});
      }

      if (pendingTemplate && pendingTemplate.slug === slug) {
        answers = templateAnswers(data, pendingTemplate.answers);

        if (sdk) {
          try {
            context = collect();
          } catch {}
        }
      }

      prefill();
      formTitle.textContent = data.nome;
      formDescription.textContent = data.descricao || '';
      summary.textContent = summarize();
      renderFields();
      dirty = false;
      restoring = false;

      typeList.value = slug;

      log('Campos recebidos', {
        slug,
        quantidade: data.campos.length
      });

      notice(
        data.campos.length ? '' : 'A API retornou este formulário sem campos. Confira a migration no banco do servidor.',
        data.campos.length ? '' : 'error'
      );

      updateBusy();
    } catch (error) {
      restoring = false;
      definition = null;
      notice(error.message, 'error');
      updateBusy();
      authLost(error);
    }
  }

  const AUTH_CODES = [
    'email_nao_confirmado',
    'token_desconhecido',
    'token_invalido',
    'dispositivo_revogado',
    'dispositivo_expirado',
    'nao_autenticado'
  ];

  function authLost(error, quiet = false) {
    if (AUTH_CODES.includes(error?.codigo)) {
      setTimeout(() => (quiet ? boot(true, true) : boot()), 0);
      return true;
    }

    return false;
  }

  function syncSteps() {
    const current = ({
      registro: 0,
      pendente: 1,
      ativo: 3
    })[conn];

    stepsCard.hidden = !(currentTab === 'settings' && (conn === 'registro' || conn === 'pendente'));

    stepItems.forEach((item, index) => {
      item.classList.toggle('done', current !== undefined && index < current);
      item.classList.toggle('current', current !== undefined && index === current);
    });
  }

  function setConn(state, info) {
    conn = state;

    if (info) pendingInfo = info;

    tabMine.hidden = state !== 'ativo';
    tabSettings.hidden = state === 'ativo';
    updateTabBadge();
    updateTratarTab();
    if (state === 'ativo' && currentTab === 'settings') currentTab = 'form';
    if (['registro', 'pendente', 'erro'].includes(state)) currentTab = 'settings';
    tabForm.classList.toggle('active', currentTab === 'form');
    tabMine.classList.toggle('active', currentTab === 'mine');
    tabTratar.classList.toggle('active', currentTab === 'tratar');
    tabSettings.classList.toggle('active', currentTab === 'settings');

    if (state === 'pendente') {
      waitText.textContent = 'Enviamos um link de confirmação para ' + (pendingInfo?.emailMascarado || 'seu e-mail') + '. Abra o e-mail e clique em “Confirmar e-mail” para liberar o envio de solicitações.';
    }

    connText.textContent = ({
      ativo: 'Conectado.',
      pendente: 'Aguardando a confirmação do e-mail.',
      registro: 'Não conectado.',
      carregando: 'Conectando…',
      erro: 'Sem conexão com o servidor.'
    })[state] || '';

    accountStatus.textContent = ({
      ativo: 'Conectado',
      pendente: 'Aguardando confirmação do e-mail',
      registro: 'Não conectado',
      carregando: 'Conectando…',
      erro: 'Sem conexão com o servidor'
    })[state] || '—';

    accountDisconnect.hidden = state !== 'ativo';

    retryButton.hidden = state !== 'erro';
    disconnectButton.hidden = !token;

    if (state === 'registro' && !overlay.hidden) {
      setTimeout(() => (mailInput.value ? consentBox : mailInput).focus(), 0);
    }

    // As notificações não dependem do modal: valem sempre que a conta está ativa.
    if (state === 'ativo') startAlertPoll();
    else stopAlertPoll();

    applyView();
  }

  function prefillNick() {
    let nick = '';

    try {
      nick = sdk?.State?.getUserInfo?.()?.userName || '';
    } catch {}

    if (nick) {
      nickInput.value = nick;
      nickInput.readOnly = true;
      nickHint.textContent = 'Detectado no WME.';
    } else if (!nickInput.value) {
      nickHint.textContent = 'Não foi possível detectar automaticamente. Informe seu apelido no WME.';
    }
  }

  async function dropToken() {
    token = '';

    await store.del(TOKEN_KEY);
    await store.del(LEGACY_KEY);

    identity = null;
    capabilities = normalizeCaps(null);
    tratarReset();
    definition = null;
    forms = [];
    answers = {};
    files = {};
    duplicateCache.clear();

    revokePreviews();
    fieldArea.replaceChildren();
    typeList.replaceChildren();
    accountText.textContent = 'Desconectado';
  }

  function startPoll() {
    stopPoll();

    const until = Date.now() + 20 * 60000;

    pollTimer = setInterval(() => {
      if (overlay.hidden || conn !== 'pendente' || Date.now() > until) {
        stopPoll();
        return;
      }

      boot(true);
    }, 6000);
  }

  function stopPoll() {
    if (pollTimer) {
      clearInterval(pollTimer);
      pollTimer = null;
    }
  }

  // ===== Verificação de alterações em segundo plano =====
  // Roda enquanto a conta estiver ativa, com o modal aberto ou fechado. Com várias abas do WME
  // abertas, só a aba "líder" consulta o servidor (Web Locks); se ela fechar, outra assume.
  // Em aba oculta o intervalo aumenta e a interface não é redesenhada (fica adiada até a aba voltar).
  // Em falhas de rede o intervalo dobra a cada falha, até ALERT_POLL_MAX_MS.
  let alertPollTimer = null;
  let alertPollRunning = false;
  let alertLeaderRelease = null;
  let alertLeaderAbort = null;
  let alertFailures = 0;
  let lastSeen = await store.get('tw_alerts_last_seen', null);

  function alertPollInterval() {
    const base = document.hidden ? ALERT_POLL_HIDDEN_MS : ALERT_POLL_VISIBLE_MS;

    return Math.min(ALERT_POLL_MAX_MS, base * 2 ** Math.min(alertFailures, 4));
  }

  function scheduleAlertPoll(delay) {
    clearTimeout(alertPollTimer);

    alertPollTimer = setTimeout(async () => {
      alertPollTimer = null;

      if (!alertPollRunning || conn !== 'ativo') {
        stopAlertPoll();
        return;
      }

      await checkAlerts();

      // O resumo da Tratativa só alimenta o selo da aba: não vale a rede com a aba oculta.
      if (!document.hidden) refreshTratarResumo().catch(() => {});

      if (alertPollRunning && conn === 'ativo') scheduleAlertPoll(alertPollInterval());
      else stopAlertPoll();
    }, delay);
  }

  // Idempotente: chamar de novo com o poll já ativo não reinicia o ciclo.
  function startAlertPoll() {
    if (alertPollRunning || conn !== 'ativo') return;

    alertPollRunning = true;

    if (!navigator.locks?.request) {
      scheduleAlertPoll(0);
      return;
    }

    const abort = new AbortController();

    alertLeaderAbort = abort;

    navigator.locks.request('tw-alert-leader', { signal: abort.signal }, () => new Promise(resolve => {
      if (!alertPollRunning || alertLeaderAbort !== abort) {
        resolve();
        return;
      }

      alertLeaderRelease = resolve;
      log('Esta aba consulta as notificações das solicitações.');
      scheduleAlertPoll(0);
    })).catch(error => {
      if (error?.name === 'AbortError') return;

      warn('Líder de notificações:', error.message);

      if (alertPollRunning && alertLeaderAbort === abort) scheduleAlertPoll(0);
    });
  }

  function stopAlertPoll() {
    alertPollRunning = false;
    clearTimeout(alertPollTimer);
    alertPollTimer = null;

    alertLeaderAbort?.abort();
    alertLeaderAbort = null;

    const release = alertLeaderRelease;

    alertLeaderRelease = null;
    release?.();
  }

  // Mantém só os registros mais recentes do mapa "solicitação -> última versão notificada".
  function pruneSeen(seen) {
    const ids = Object.keys(seen);

    if (ids.length <= SEEN_MAX) return false;

    ids.sort((a, b) => (Date.parse(seen[b]) || 0) - (Date.parse(seen[a]) || 0));

    for (const old of ids.slice(SEEN_MAX)) delete seen[old];

    return true;
  }

  let alertsLoading = false;
  async function checkAlerts() {
    if (alertsLoading || conn !== 'ativo' || !identity) return;
    alertsLoading = true;
    const run = async () => {
      const accountId = String(identity.id);
      const credential = token;
      const key = 'tw_notified_updates_v1_' + accountId;
      const cursorKey = 'tw_alerts_cursor_v1_' + accountId;
      const cursor = await store.get(cursorKey, null);
      const data = await api('GET', '/solicitacoes/alteracoes' + (cursor ? '?since=' + encodeURIComponent(cursor) : ''));

      // A consulta respondeu: zera o backoff de falhas.
      alertFailures = 0;

      if (!identity || String(identity.id) !== accountId || credential !== token) return;
      const seen = await store.get(key, {});

      // Primeira vez neste navegador/conta: o servidor pode devolver o histórico inteiro.
      // Só registramos a linha de base; alertas valem para o que mudar daqui em diante.
      if (!cursor && !Object.keys(seen).length) {
        for (const item of (data.alteracoes || [])) {
          if (item.id != null && item.atualizadoEm) seen[String(item.id)] = item.atualizadoEm;
        }

        pruneSeen(seen);
        await store.set(key, seen);

        if (data.servidorEm) {
          lastSeen = data.servidorEm;
          await store.set(cursorKey, lastSeen);
        }

        return;
      }

      await ensureUnread();
      let unreadChanged = false;
      let seenChanged = false;

      try {
        for (const item of (data.alteracoes || [])) {
          const version = item.atualizadoEm;
          if (item.id == null || !version) continue;
          const id = String(item.id);
          const stamp = Date.parse(version);
          const previous = seen[id];
          if (previous && (previous === version || (Number.isFinite(stamp) && stamp <= Date.parse(previous)))) continue;
          seen[id] = version;
          seenChanged = true;
          await alerts.notification.add({
            id: 'solicitacao-' + item.id + '-' + version,
            title: 'Solicitação atualizada',
            message: item.resumo || ('#' + item.id + ' — ' + (item.statusLabel || item.status || 'atualizada')),
            buttonText: 'Abrir', action: 'abrir-solicitacao',
            data: { id: item.id, url: requestUrl(item) }
          });
          // Só considera "já visto" se a pessoa está de fato olhando o detalhe agora.
          const viewing = modalOpen && !document.hidden && !detailCard.hidden && String(openDetailId) === id;
          if (unreadAccount === accountId && !viewing) {
            unread[id] = version;
            unreadChanged = true;
          }
        }
      } finally {
        // Uma única gravação por ciclo (antes era uma por item).
        if (seenChanged) {
          pruneSeen(seen);
          await store.set(key, seen);
        }
      }

      if (unreadChanged && unreadAccount === accountId) {
        await store.set(unreadKeyFor(accountId), unread);

        // Aba oculta: adia o redesenho; a interface é atualizada quando a aba voltar ao foco.
        if (document.hidden) {
          uiDirty = true;
        } else {
          updateTabBadge();
          markUnreadRows();
        }
      }

      if (data.servidorEm) {
        lastSeen = data.servidorEm;
        await store.set(cursorKey, lastSeen);
      }
    };
    try {
      if (navigator.locks?.request) await navigator.locks.request('tw-alert-poll', run);
      else await run();
    } catch (error) {
      warn('Alertas:', error.message);
      // Falha de rede é transitória: o próximo ciclo tenta de novo, com espera maior a cada falha.
      // Só credencial inválida reconecta.
      if (!authLost(error, true)) alertFailures = Math.min(alertFailures + 1, 8);
    }
    finally { alertsLoading = false; }
  }

  async function applyBootstrap(data, quiet = false) {
    if (data.estado === 'pendente') {
      capabilities = normalizeCaps(null);
      tratarReset();
      identity = null;
      definition = null;
      forms = [];
      typeList.replaceChildren();
      accountText.textContent = 'Aguardando confirmação do e-mail';

      setConn('pendente', data.usuario);
      startPoll();

      return;
    }

    if (data.estado !== 'ativo' || !data.usuario?.id || !Array.isArray(data.formularios)) {
      throw new Error('Resposta de bootstrap inválida.');
    }

    stopPoll();
    clearTimeout(saveTimer);

    definition = null;
    answers = {};
    files = {};
    revokePreviews();
    fieldArea.replaceChildren();

    identity = data.usuario;
    forms = data.formularios;
    capabilities = normalizeCaps(data.capacidades);
    tratarReset();

    accountText.textContent = (identity.nome || identity.wazeNickname || 'Usuário') + ' · ' + (identity.wazeNickname || '');
    typeList.replaceChildren();

    const placeholder = el('option', 'Escolher solicitação…', typeList);
    placeholder.value = '';

    for (const form of forms) {
      const option = el('option', form.nome, typeList);
      option.value = form.slug;
    }

    typeList.onchange = () => {
      const slug = typeList.value;

      if (slug) {
        choose(slug);
      }
    };

    setConn('ativo');
    ensureUnread().catch(() => {});
    purgeStaleStorage().catch(error => warn('Limpeza do armazenamento:', error.message));
    settings.hidden = true;
    syncSteps();

    if (quiet) {
      // Conexão em segundo plano não escreve avisos; só limpa um erro antigo que ficou na tela.
      if (status.classList.contains('error')) notice('');
    } else {
      notice(
        forms.length ? 'Conectado. Escolha um formulário.' : 'Nenhum formulário disponível para sua conta.',
        'success'
      );
    }
  }

  async function boot(silent = false, quiet = false) {
    if (busy) return;

    busy = true;
    updateBusy();

    if (!silent) setConn('carregando');

    try {
      if (!token) {
        setConn('registro');
        return;
      }

      await applyBootstrap(await api('GET', '/bootstrap'), quiet);
    } catch (error) {
      if (error.codigo === 'token_desconhecido' || error.codigo === 'token_invalido') {
        stopPoll();
        setConn('registro');
      } else if (error.codigo === 'dispositivo_revogado') {
        stopPoll();
        await dropToken();
        setConn('registro');
        notice('A conexão anterior foi encerrada. Conecte novamente.', 'error');
      } else if (error.codigo === 'dispositivo_expirado') {
        stopPoll();
        await dropToken();
        setConn('registro');
        notice('Este dispositivo expirou por inatividade. Conecte novamente.', 'error');
      } else {
        // Na conexão automática ainda estamos em "carregando": falha de rede vira "erro",
        // e o autoConnect agenda nova tentativa.
        if (!silent || conn === 'carregando') setConn('erro');
        if (!quiet) notice(error.message, 'error');
      }
    } finally {
      busy = false;
      updateBusy();
    }
  }

  // ===== Conexão automática =====
  // Se este navegador já foi conectado antes (há token guardado), reconecta em segundo plano
  // assim que o script carrega, sem esperar a pessoa abrir o modal. Falhas transitórias
  // (rede, servidor fora) são repetidas com espera exponencial (com variação aleatória) até
  // AUTO_RETRY_MAX_MS. Com a aba oculta nenhuma tentativa é feita: ao voltar ao foco, retoma.
  function scheduleAutoConnect() {
    clearTimeout(autoTimer);

    const base = Math.min(AUTO_RETRY_MAX_MS, AUTO_RETRY_BASE_MS * 2 ** Math.min(autoAttempts, 6));
    const delay = Math.round(base * (0.85 + Math.random() * 0.3));

    autoAttempts++;
    autoTimer = setTimeout(() => { autoConnect(); }, delay);
  }

  async function autoConnect(force = false) {
    clearTimeout(autoTimer);
    autoTimer = null;

    if (!token) return;
    if (conn === 'ativo' && !force) return;

    // Aba oculta: não gasta rede nem CPU; o handler de visibilidade chama de novo ao voltar.
    if (document.hidden && !force) return;

    if (busy) {
      scheduleAutoConnect();
      return;
    }

    await boot(true, true);

    if (conn === 'ativo') {
      autoAttempts = 0;
      return;
    }

    // 'registro' e 'pendente' dependem da pessoa; só erro de rede/servidor justifica repetir.
    if ((conn === 'erro' || conn === 'carregando') && token) scheduleAutoConnect();
  }

  async function register() {
    if (busy) return;

    mailError.textContent = '';
    nickError.textContent = '';

    const email = mailInput.value.trim();
    const nick = nickInput.value.trim();
    const nome = nameInput.value.trim();

    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      mailError.textContent = 'Informe um e-mail válido.';
      mailInput.focus();
      return;
    }

    if (!nick) {
      nickError.textContent = 'Informe seu apelido no WME.';
      nickInput.focus();
      return;
    }

    if (!consentBox.checked) {
      notice('Marque a concordância para continuar.', 'error');
      consentBox.focus();
      return;
    }

    busy = true;
    updateBusy();
    notice('');

    let retry = false;

    try {
      if (!token) {
        token = randomToken();
        await store.set(TOKEN_KEY, token);
        await store.del(LEGACY_KEY);
      }

      const data = await api('POST', '/registrar', {
        email,
        wazeNickname: nick,
        nome: nome || undefined,
        scriptVersion: VERSION
      });

      setConn('pendente', data);
      startPoll();

      notice(
        data.emailEnviado === false
          ? 'Conta registrada, mas o e-mail não pôde ser enviado agora. Use “Reenviar e-mail”.'
          : 'E-mail de confirmação enviado.',
        data.emailEnviado === false ? 'error' : 'success'
      );
    } catch (error) {
      if (error.errors?.email) mailError.textContent = [].concat(error.errors.email).join(' ');
      if (error.errors?.wazeNickname) nickError.textContent = [].concat(error.errors.wazeNickname).join(' ');

      if (error.codigo === 'token_ja_registrado') retry = true;
      else notice(error.message, 'error');
    } finally {
      busy = false;
      updateBusy();
    }

    if (retry) await boot();
  }

  async function resend() {
    if (busy) return;

    busy = true;
    updateBusy();

    let retry = false;

    try {
      const data = await api('POST', '/verificacao/reenviar');

      if (data.estado === 'ativo') {
        retry = true;
      } else {
        setConn('pendente', data);

        notice(
          data.emailEnviado === false
            ? 'Não foi possível enviar o e-mail agora. Tente novamente em instantes.'
            : 'Novo e-mail enviado.',
          data.emailEnviado === false ? 'error' : 'success'
        );
      }
    } catch (error) {
      if (error.codigo === 'aguarde') {
        const seconds = Math.max(1, Number(error.data?.aguardarSegundos) || 60);
        const text = seconds >= 60 ? Math.ceil(seconds / 60) + ' min' : seconds + ' s';

        notice('Aguarde ' + text + ' para reenviar o e-mail.', 'error');
      } else {
        notice(error.message, 'error');
      }

      authLost(error);
    } finally {
      busy = false;
      updateBusy();
    }

    if (retry) await boot();
  }

  async function disconnect(confirmFirst = true) {
    if (busy) return;

    if (confirmFirst && !(await confirmDialog(
      'Desconectar',
      'Desconectar este navegador do ToolboxWaze? Você precisará confirmar o e-mail novamente.',
      'Desconectar'
    ))) {
      return;
    }

    busy = true;
    updateBusy();
    stopPoll();
    stopAlertPoll();
    clearTimeout(autoTimer);
    autoTimer = null;
    clearTimeout(saveTimer);

    try {
      if (token) {
        await api('POST', '/dispositivo/revogar');
      }
    } catch (error) {
      warn('Revogação no servidor falhou:', error.message);
    }

    await dropToken();
    setConn('registro');
    settings.hidden = true;
    syncSteps();
    notice('Desconectado deste navegador.');

    busy = false;
    updateBusy();
  }

  function requestUrl(item) {
    const candidate = item.url || item.link || (item.id != null ? '/solicitacoes/' + encodeURIComponent(String(item.id)) : null);

    if (!candidate) return null;

    try {
      const url = new URL(candidate, BASE);

      return url.origin === new URL(BASE).origin && url.protocol === 'https:' ? url.href : null;
    } catch {
      return null;
    }
  }

  // ===== Novidades (não lidas) =====
  function unreadKeyFor(accountId) {
    return 'tw_unread_v1_' + accountId;
  }

  function unreadCount() {
    return Object.keys(unread).length;
  }

  function updateTabBadge() {
    const count = unreadCount();

    tabMine.replaceChildren(document.createTextNode('Minhas solicitações'));

    if (count > 0) el('span', count > 99 ? '99+' : String(count), tabMine, 'tab-badge');

    tabMine.setAttribute(
      'aria-label',
      count > 0
        ? 'Minhas solicitações, ' + count + (count === 1 ? ' com novidade' : ' com novidades')
        : 'Minhas solicitações'
    );
  }

  function ensureUnread() {
    if (!identity) return Promise.resolve();

    const accountId = String(identity.id);

    if (unreadAccount !== accountId) {
      unreadAccount = accountId;
      unread = {};
      unreadPromise = store.get(unreadKeyFor(accountId), {})
        .then(saved => {
          if (unreadAccount === accountId) unread = saved && typeof saved === 'object' ? saved : {};
          updateTabBadge();
        })
        .catch(() => {});
    }

    return unreadPromise || Promise.resolve();
  }

  function markUnreadRows() {
    for (const row of mineList.querySelectorAll('tr[data-id]')) {
      const isNew = Object.hasOwn(unread, row.dataset.id);
      const cell = row.children[2];
      const pill = cell?.querySelector('.news-pill');

      row.classList.toggle('has-news', isNew);

      if (isNew && !pill && cell) el('span', 'Novo', cell, 'news-pill');
      else if (!isNew && pill) pill.remove();
    }

    updateChips();
  }

  async function markRead(id) {
    if (id == null) return;

    await ensureUnread();

    const key = String(id);

    if (!Object.hasOwn(unread, key) || !identity) return;

    delete unread[key];
    await store.set(unreadKeyFor(String(identity.id)), unread);
    updateTabBadge();
    markUnreadRows();
  }

  async function markAllRead() {
    await ensureUnread();

    if (!identity || !unreadCount()) return;

    unread = {};
    await store.set(unreadKeyFor(String(identity.id)), unread);
    updateTabBadge();

    if (mineFilter === 'news') mineFilter = 'all';

    drawMine();
    updateChips();
  }

  // ===== Modelos (respostas de solicitações já enviadas, guardadas só neste navegador) =====
  async function loadTemplates() {
    if (!identity) {
      templates = {};
      return;
    }

    const saved = await store.get('tw_templates_v1_' + String(identity.id), {});

    templates = saved && typeof saved === 'object' ? saved : {};
  }

  async function saveTemplate(data, payload) {
    const id = data?.solicitacao?.id;

    if (id == null || !identity || !definition) return;

    const key = 'tw_templates_v1_' + String(identity.id);
    const saved = await store.get(key, {});
    const all = saved && typeof saved === 'object' ? saved : {};

    all[String(id)] = {
      slug: definition.slug,
      nome: definition.nome || definition.slug,
      answers: structuredClone(payload.respostas),
      savedAt: Date.now()
    };

    const ids = Object.keys(all).sort((a, b) => (all[b].savedAt || 0) - (all[a].savedAt || 0));

    for (const old of ids.slice(30)) delete all[old];

    await store.set(key, all);
  }

  // Copia só o que é do usuário: campos preenchidos pelo contexto do WME, permalinks,
  // anexos e confirmações obrigatórias ficam de fora para serem refeitos.
  function templateAnswers(def, saved) {
    const result = {};

    for (const field of def.campos) {
      if (field.tipo === 'file' || field.preenchimento || field.validacao === 'permalink') continue;
      if (field.valorObrigatorio !== undefined) continue;
      if (!saved || !Object.hasOwn(saved, field.chave)) continue;

      const value = saved[field.chave];

      if (['select', 'radio'].includes(field.tipo) && !(field.opcoes || []).some(option => option.value === value)) continue;

      result[field.chave] = value;
    }

    return result;
  }

  async function useTemplate(id) {
    if (busy || unresolved || !identity) return;

    const tpl = templates[String(id)];

    if (!tpl) return;

    if (!forms.some(form => form.slug === tpl.slug)) {
      notice('O formulário desta solicitação não está mais disponível.', 'error');
      return;
    }

    const draft = await store.get('tw3_draft_' + String(identity.id) + '_' + tpl.slug);
    const hasDraft = Boolean(
      draft &&
      Date.now() - draft.updatedAt < DRAFT_TTL_MS &&
      Object.keys(draft.answers || {}).length
    );

    if (
      (hasDraft || (dirty && definition?.slug === tpl.slug)) &&
      !(await confirmDialog(
        'Usar como modelo',
        'Já existe um rascunho deste formulário. Ele será substituído pelas respostas da solicitação #' + id + '. Continuar?',
        'Usar modelo'
      ))
    ) {
      return;
    }

    pendingTemplate = { slug: tpl.slug, answers: tpl.answers };
    showTab('form');

    try {
      await choose(tpl.slug);
    } finally {
      pendingTemplate = null;
    }

    if (definition?.slug === tpl.slug) {
      dirty = true;
      await saveNow();
      scroll.scrollTop = 0;
      notice('Modelo da solicitação #' + id + ' aplicado. Revise os campos: o contexto do WME foi recapturado e os anexos precisam ser adicionados de novo.', 'success');
    }
  }

  // ===== Colar print (Ctrl+V) nos campos de anexo =====
  const PASTE_EXT = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/webp': 'webp', 'image/gif': 'gif' };

  function pickFileField(path) {
    const fields = (definition?.campos || []).filter(field => field.tipo === 'file' && visible(field));
    const box = path.find(node => node && node.classList && node.dataset && node.classList.contains('field') && node.dataset.key);
    const hit = box && fields.find(field => field.chave === box.dataset.key);

    return hit || fields.find(field => (files[field.chave] || []).length < (field.maxArquivos || 1)) || fields[0] || null;
  }

  // Se a imagem passar do limite do campo, tenta reencodar (webp/jpeg) antes de desistir.
  async function fitImage(file, maxBytes, allowed) {
    if (file.size <= maxBytes) return file;

    const type = ['image/webp', 'image/jpeg'].find(item => allowed.includes(item));

    if (!type || typeof createImageBitmap !== 'function') return null;

    let bitmap;

    try {
      bitmap = await createImageBitmap(file);
    } catch {
      return null;
    }

    try {
      const base = file.name.replace(/\.[^.]+$/, '');

      for (const scale of [1, 0.8, 0.6, 0.45]) {
        const canvas = document.createElement('canvas');

        canvas.width = Math.max(1, Math.round(bitmap.width * scale));
        canvas.height = Math.max(1, Math.round(bitmap.height * scale));

        const ctx = canvas.getContext('2d');

        ctx.fillStyle = '#fff';
        ctx.fillRect(0, 0, canvas.width, canvas.height);
        ctx.drawImage(bitmap, 0, 0, canvas.width, canvas.height);

        for (const quality of [0.9, 0.8, 0.7, 0.6]) {
          const blob = await new Promise(resolve => canvas.toBlob(resolve, type, quality));

          if (blob && blob.type === type && blob.size <= maxBytes) {
            return new File([blob], base + '.' + PASTE_EXT[type], { type });
          }
        }

        // Libera o bitmap do canvas intermediário antes da próxima escala.
        canvas.width = 0;
        canvas.height = 0;
      }
    } finally {
      bitmap.close?.();
    }

    return null;
  }

  async function pasteImages(field, images) {
    const allowed = field.mimeTypes || ['image/jpeg', 'image/png', 'image/webp'];
    const maxBytes = field.maxBytes || 1048576;
    const limit = field.maxArquivos || 1;
    const pad = number => String(number).padStart(2, '0');
    const now = new Date();
    const stamp = now.getFullYear() + pad(now.getMonth() + 1) + pad(now.getDate()) + '-' +
      pad(now.getHours()) + pad(now.getMinutes()) + pad(now.getSeconds());
    const ready = [];
    const problems = [];

    for (const [index, image] of images.entries()) {
      if (!allowed.includes(image.type)) {
        problems.push('formato ' + (image.type || 'desconhecido') + ' não permitido');
        continue;
      }

      const named = new File(
        [image],
        'print-' + stamp + (index ? '-' + (index + 1) : '') + '.' + (PASTE_EXT[image.type] || 'png'),
        { type: image.type }
      );
      const fitted = await fitImage(named, maxBytes, allowed);

      if (!fitted) {
        problems.push('imagem maior que ' + Math.round(maxBytes / 1024) + ' KB');
        continue;
      }

      ready.push(fitted);
    }

    if (!ready.length) {
      notice('Não foi possível anexar: ' + problems.join('; ') + '.', 'error');
      return;
    }

    const current = limit > 1 ? (files[field.chave] || []) : [];
    const added = ready.slice(0, Math.max(0, limit - current.length));

    if (!added.length) {
      notice('Este campo aceita no máximo ' + limit + ' arquivo(s). Remova um para colar outro.', 'error');
      return;
    }

    files[field.chave] = current.concat(added);
    dirty = true;
    renderFields();

    const skipped = ready.length - added.length + problems.length;

    notice(
      'Imagem colada em “' + field.label + '” (' + files[field.chave].length + '/' + limit + ').' +
        (skipped ? ' ' + skipped + ' não adicionada(s).' : ''),
      skipped ? 'error' : 'success'
    );

    fieldArea.querySelector('[data-key="' + field.chave + '"]')?.scrollIntoView?.({ block: 'nearest' });
  }

  function handlePaste(event) {
    if (overlay.hidden || currentTab !== 'form' || conn !== 'ativo' || !definition) return;

    const items = Array.from(event.clipboardData?.items || []);
    const images = items
      .filter(item => item.kind === 'file' && /^image\//.test(item.type))
      .map(item => item.getAsFile())
      .filter(Boolean);

    if (!images.length) return;

    const path = event.composedPath();
    const typing = Boolean(path[0]?.matches?.('textarea,input:not([type=checkbox]):not([type=radio]):not([type=file])'));

    // Colar texto num campo de texto continua funcionando normalmente.
    if (typing && items.some(item => item.kind === 'string' && item.type === 'text/plain')) return;

    event.preventDefault();
    event.stopPropagation();

    if (busy) return;

    const field = pickFileField(path);

    if (!field) {
      notice('Este formulário não tem campo de anexo.', 'error');
      return;
    }

    pasteImages(field, images).catch(error => {
      warn('Colar imagem:', error.message);
      notice('Não foi possível colar a imagem.', 'error');
    });
  }

  // ===== Tratativa: aba visível só para quem o servidor autoriza =====
  // A permissão real é decidida pela API em cada chamada. Aqui só se decide
  // se a interface aparece, a partir de `capacidades` vindo do /bootstrap.
  const TRATAR_FILTROS = [
    ['abertas', 'Abertas'],
    ['pendente', 'Pendentes'],
    ['em_analise', 'Em análise'],
    ['em_andamento', 'Em andamento'],
    ['aguardando', 'Aguardando'],
    ['resolvida', 'Resolvidas'],
    ['negada', 'Negadas'],
    ['todas', 'Todas']
  ];
  const STATUS_FINAIS = ['resolvida', 'negada', 'cancelada'];

  function normalizeCaps(value) {
    return {
      tratar: value?.tratar === true,
      admin: value?.admin === true,
      champ: value?.champ === true,
      tipos: Array.isArray(value?.tipos) ? value.tipos.map(String) : null
    };
  }

  function canTratar() {
    return conn === 'ativo' && Boolean(identity) && capabilities.tratar === true;
  }

  // Libera os blobs dos anexos da Tratativa (imagens carregadas via GM_xmlhttpRequest).
  function clearTratarUrls() {
    for (const url of tratarUrls) URL.revokeObjectURL(url);
    tratarUrls = [];
  }

  function tratarReset() {
    tratarSeq++;
    tratar = { items: [], total: 0, pagina: 1, status: 'abertas', q: '', temMais: false };
    tratarUi = null;
    tratarResumo = null;
    tratarDetailId = null;
    clearTratarUrls();
    tratarList.replaceChildren();
    tratarDetailBody.replaceChildren();
  }

  function renderTratarBadge() {
    const pending = canTratar() ? Number(tratarResumo?.pendentes) || 0 : 0;

    tabTratar.replaceChildren(document.createTextNode('Tratativa'));

    if (pending > 0) el('span', pending > 99 ? '99+' : String(pending), tabTratar, 'tab-badge');

    tabTratar.setAttribute(
      'aria-label',
      pending > 0 ? 'Tratativa, ' + pending + (pending === 1 ? ' pendente' : ' pendentes') : 'Tratativa'
    );
  }

  function updateTratarTab() {
    const allowed = canTratar();

    tabTratar.hidden = !allowed;

    if (!allowed) {
      if (currentTab === 'tratar') currentTab = 'form';
      tratarResumo = null;
    }

    tabForm.classList.toggle('active', currentTab === 'form');
    tabTratar.classList.toggle('active', currentTab === 'tratar');

    renderTratarBadge();
  }

  function handleTratarError(error, silent = false) {
    if (error?.codigo === 'sem_permissao' || error?.codigo === 'conta_bloqueada') {
      capabilities = normalizeCaps(null);
      tratarReset();
      updateTratarTab();
      applyView();

      if (!silent) notice('Você não tem mais permissão para tratar solicitações.', 'error');

      return;
    }

    if (authLost(error, silent)) return;

    if (!silent) notice(error?.message || 'Falha na tratativa.', 'error');
  }

  async function refreshTratarResumo() {
    if (!canTratar()) return;

    try {
      const data = await api('GET', '/tratativa/resumo');

      if (!canTratar()) return;

      tratarResumo = data;

      // O selo da aba é leve; os chips só existem com o modal aberto.
      renderTratarBadge();
      if (modalOpen) updateTratarChips();
    } catch (error) {
      handleTratarError(error, true);
    }
  }

  function fmtDateTime(value) {
    const date = new Date(value);

    return Number.isNaN(date.getTime()) ? '—' : date.toLocaleString();
  }

  function updateTratarChips() {
    if (!tratarUi) return;

    const counts = tratarResumo?.porStatus || {};
    const totals = {
      ...counts,
      abertas: tratarResumo?.abertas,
      todas: tratarResumo ? Object.values(counts).reduce((sum, value) => sum + Number(value || 0), 0) : undefined
    };

    tratarUi.chips.replaceChildren();

    for (const [key, label] of TRATAR_FILTROS) {
      const chip = el('button', label, tratarUi.chips, 'chip');

      chip.type = 'button';
      chip.dataset.key = key;
      chip.setAttribute('aria-pressed', String(tratar.status === key));

      if (totals[key] != null && Number.isFinite(Number(totals[key]))) el('span', String(totals[key]), chip, 'n');

      chip.onclick = () => {
        tratar.status = key;
        updateTratarChips();
        tratarUi.chips.querySelector('[data-key="' + key + '"]')?.focus();
        fetchTratar(false);
      };
    }
  }

  function buildTratarToolbar() {
    tratarList.replaceChildren();

    const tools = el('div', null, tratarList, 'mine-tools');
    const search = el('input', null, tools, 'mine-search');

    search.type = 'search';
    search.placeholder = 'Buscar por número ou solicitante…';
    search.setAttribute('aria-label', 'Buscar solicitações para tratar');
    search.value = tratar.q;

    // Debounce: só consulta o servidor depois que a pessoa para de digitar.
    let timer = null;

    search.oninput = () => {
      clearTimeout(timer);
      timer = setTimeout(() => {
        tratar.q = search.value;
        fetchTratar(false);
      }, SEARCH_DEBOUNCE_MS);
    };

    const chips = el('div', null, tools, 'mine-chips');

    chips.setAttribute('role', 'group');
    chips.setAttribute('aria-label', 'Filtrar por status');

    const reload = el('button', 'Atualizar', tools, 'chip link');

    reload.type = 'button';
    reload.onclick = () => {
      fetchTratar(false);
      refreshTratarResumo();
    };

    tratarUi = { search, chips, host: el('div', null, tratarList) };
    updateTratarChips();
  }

  async function fetchTratar(append = false) {
    if (!canTratar() || !tratarUi) return;

    const seq = ++tratarSeq;
    const page = append ? tratar.pagina + 1 : 1;
    const query = new URLSearchParams({
      status: tratar.status,
      pagina: String(page),
      limite: String(RENDER_BATCH),
      ordem: ['abertas', 'pendente'].includes(tratar.status) ? 'antigas' : 'recentes'
    });

    if (tratar.q.trim()) query.set('q', tratar.q.trim());

    if (!append) tratarUi.host.replaceChildren(el('p', 'Carregando…', null, 'mine-empty'));

    try {
      const data = await api('GET', '/tratativa/fila?' + query.toString());

      if (seq !== tratarSeq || !tratarUi) return;

      tratar.items = append ? tratar.items.concat(data.itens || []) : (data.itens || []);
      tratar.total = Number(data.total) || 0;
      tratar.pagina = Number(data.pagina) || page;
      tratar.temMais = data.temMais === true;
      drawTratar(append ? (data.itens || []) : null);
    } catch (error) {
      if (seq !== tratarSeq || !tratarUi) return;

      tratarUi.host.replaceChildren(el('p', error.message, null, 'mine-empty error-text'));
      handleTratarError(error, true);
    }
  }

  const TRATAR_COLUMNS = ['ID', 'Solicitação', 'Solicitante', 'Status', 'Data', 'Ações'];

  function buildTratarRow(item) {
    const row = el('tr', null, null);

    row.dataset.id = String(item.id);

    el('td', '#' + item.id, row);
    el('td', item.formulario || item.tipoLabel || 'Solicitação', row);
    el('td', item.solicitante?.usuario || item.solicitante?.nome || '—', row);
    el('span', item.statusLabel || item.status || '—', el('td', null, row), 'mine-status ' + statusClassOf(item));
    el('td', fmtDateTime(item.criadaEm), row);

    const actions = el('td', null, row, 'actions');
    const open = el('button', 'Tratar', actions, 'primary');

    open.type = 'button';
    open.setAttribute('aria-label', 'Tratar solicitação #' + item.id);
    open.onclick = () => openTratar(item.id);

    const url = requestUrl(item);

    if (url) {
      const link = el('a', 'Abrir', actions);

      link.href = url;
      link.target = '_blank';
      link.rel = 'noopener noreferrer';
    }

    Array.from(row.children).forEach((cell, index) => { cell.dataset.label = TRATAR_COLUMNS[index]; });

    return row;
  }

  function updateTratarMore() {
    if (!tratarUi) return;

    if (!tratar.temMais) {
      tratarUi.more?.remove();
      tratarUi.more = null;
      return;
    }

    if (!tratarUi.more) {
      const more = el('button', null, tratarUi.host, 'chip');

      more.type = 'button';
      more.style.margin = '12px 18px';
      more.onclick = () => fetchTratar(true);
      tratarUi.more = more;
    }

    const remaining = Math.max(0, tratar.total - tratar.items.length);

    tratarUi.more.textContent = remaining > 0 ? 'Mostrar mais (' + remaining + ' restantes)' : 'Mostrar mais';
  }

  // Sem argumento: desenha a lista do zero. Com `added`: só acrescenta as linhas novas
  // (página seguinte do servidor) sem reconstruir as que já estão na tela.
  function drawTratar(added = null) {
    if (!tratarUi) return;

    const host = tratarUi.host;

    if (added && tratarUi.tbody?.isConnected) {
      const fragment = document.createDocumentFragment();

      for (const item of added) fragment.append(buildTratarRow(item));

      tratarUi.tbody.append(fragment);
      tratarUi.caption.textContent = 'Tratativa · ' + tratar.items.length + ' de ' + tratar.total;
      updateTratarMore();

      return;
    }

    host.replaceChildren();
    tratarUi.tbody = null;
    tratarUi.caption = null;
    tratarUi.more = null;

    if (!tratar.items.length) {
      el(
        'p',
        tratar.q || tratar.status !== 'abertas' ? 'Nenhuma solicitação encontrada com esses filtros.' : 'Nenhuma solicitação aberta para tratar.',
        host,
        'mine-empty'
      );
      return;
    }

    const table = el('table', null, host, 'table');
    const caption = el('caption', null, table);

    caption.textContent = 'Tratativa · ' + tratar.items.length + ' de ' + tratar.total;

    const headRow = el('tr', null, el('thead', null, table));

    TRATAR_COLUMNS.forEach(label => {
      el('th', label, headRow).scope = 'col';
    });

    const tbody = el('tbody', null, table);
    const fragment = document.createDocumentFragment();

    for (const item of tratar.items) fragment.append(buildTratarRow(item));

    tbody.append(fragment);

    tratarUi.tbody = tbody;
    tratarUi.caption = caption;
    updateTratarMore();
  }

  function startTratar() {
    buildTratarToolbar();
    fetchTratar(false);
    refreshTratarResumo();
  }

  function showTratarList() {
    tratarDetailId = null;
    clearTratarUrls();
    tratarDetail.hidden = true;
    tratarCard.hidden = false;
    tratarDetailBody.replaceChildren();
    fetchTratar(false);
    refreshTratarResumo();
  }

  // Anexo é binário e exige o token: busca pelo GM e vira blob local.
  function apiBlob(path) {
    const credential = token;

    return new Promise((resolve, reject) => {
      GM_xmlhttpRequest({
        method: 'GET',
        url: API + path,
        anonymous: true,
        timeout: 25000,
        responseType: 'blob',
        headers: { 'X-API-TOKEN': credential },
        onload: response => {
          if (response.status >= 200 && response.status < 300 && response.response) resolve(response.response);
          else reject(new Error('HTTP ' + response.status));
        },
        onerror: () => reject(new Error('Falha de rede.')),
        ontimeout: () => reject(new Error('Tempo esgotado.'))
      });
    });
  }

  function goToContext(ctx) {
    const lat = Number(ctx?.center?.lat);
    const lon = Number(ctx?.center?.lon);

    if (!sdk || !Number.isFinite(lat) || !Number.isFinite(lon)) {
      notice('Não foi possível localizar no mapa: SDK ou coordenadas indisponíveis.', 'error');
      return;
    }

    const zoom = Number(ctx.zoom);

    try {
      sdk.Map.setMapCenter({
        lonLat: { lon, lat },
        zoomLevel: Number.isFinite(zoom) && zoom >= 12 && zoom <= 22 ? Math.round(zoom) : 18
      });
    } catch (error) {
      warn('Ir ao local:', error.message);
      notice('Não foi possível mover o mapa.', 'error');
      return;
    }

    // Seleção é "melhor esforço": os objetos podem ainda não estar carregados.
    const groups = { segment: [], venue: [] };

    for (const object of Array.isArray(ctx.objetos) ? ctx.objetos : []) {
      if (object?.type === 'segment' && Number.isFinite(Number(object.id))) groups.segment.push(Number(object.id));
      else if (object?.type === 'venue' && object.id != null) groups.venue.push(String(object.id));
    }

    const type = groups.segment.length ? 'segment' : groups.venue.length ? 'venue' : null;

    if (type) {
      setTimeout(() => {
        try {
          sdk.Editing.setSelection({ selection: { objectType: type, ids: groups[type] } });
        } catch (error) {
          warn('Seleção do local:', error.message);
        }
      }, 1200);
    }

    close();
  }

  async function openTratar(id, options = {}) {
    if (!canTratar()) return;

    const keepScroll = options.keepScroll ? scroll.scrollTop : 0;

    tratarDetailId = id;
    clearTratarUrls();
    tratarCard.hidden = true;
    tratarDetail.hidden = false;
    tratarDetailTitle.textContent = 'Solicitação #' + id;
    tratarDetailBody.replaceChildren(el('p', 'Carregando…', null, 'muted'));

    try {
      const data = await api('GET', '/tratativa/' + encodeURIComponent(String(id)));

      if (String(tratarDetailId) !== String(id)) return;

      renderTratarDetail(data);
      scroll.scrollTop = keepScroll;
    } catch (error) {
      if (String(tratarDetailId) !== String(id)) return;

      tratarDetailBody.replaceChildren(el('p', error.message, null, 'error-text'));
      handleTratarError(error, true);
    }
  }

  function renderTratarDetail(data) {
    const body = tratarDetailBody;

    body.replaceChildren();

    const top = el('div', null, body, 't-sec');
    const titleLine = el('div', null, top, 't-meta');

    el('strong', data.formulario || data.tipoLabel || 'Solicitação', titleLine);
    el('span', data.statusLabel || data.status || '—', titleLine, 'mine-status ' + statusClassOf(data));

    const meta = el('div', null, top, 't-meta');

    el('span', 'Solicitante: ' + (data.solicitante?.usuario || data.solicitante?.nome || '—'), meta);
    el('span', 'Criada: ' + fmtDateTime(data.criadaEm), meta);
    el('span', 'Atualizada: ' + fmtDateTime(data.atualizadaEm), meta);

    if (Array.isArray(data.responsaveis) && data.responsaveis.length) {
      el('span', 'Responsáveis: ' + data.responsaveis.join(', '), meta);
    }

    const siteUrl = requestUrl(data);

    if (siteUrl) {
      const link = el('a', 'Abrir no site', meta);

      link.href = siteUrl;
      link.target = '_blank';
      link.rel = 'noopener noreferrer';
    }

    if (Array.isArray(data.respostas) && data.respostas.length) {
      const section = el('div', null, body, 't-sec');

      el('h4', 'Dados enviados', section);

      const list = el('dl', null, section, 't-kv');

      for (const item of data.respostas) {
        el('dt', item.label, list);

        const dd = el('dd', null, list);
        const value = String(item.valor ?? '');

        if (/^https?:\/\//i.test(value)) {
          const anchor = el('a', value, dd);

          anchor.href = value;
          anchor.target = '_blank';
          anchor.rel = 'noopener noreferrer';
        } else {
          dd.textContent = value || '—';
        }
      }
    }

    const ctx = data.contexto;

    if (Number.isFinite(Number(ctx?.center?.lat)) && Number.isFinite(Number(ctx?.center?.lon))) {
      const section = el('div', null, body, 't-sec');

      el('h4', 'Local no mapa', section);

      const objects = Array.isArray(ctx.objetos) ? ctx.objetos : [];
      const segments = objects.filter(object => object?.type === 'segment').length;
      const venues = objects.filter(object => object?.type === 'venue').length;
      const names = objects.slice(0, 5).map(object => object.name || object.streetName || '#' + object.id).join(', ');

      el(
        'p',
        'Capturado em ' + fmtDateTime(ctx.capturadoEm) + ' · ' + segments + ' segmento(s) e ' + venues + ' local(is) selecionados' + (names ? ': ' + names : '') + '.',
        section,
        'muted'
      );

      const go = el('button', 'Ir ao local no WME', section, 'primary');

      go.type = 'button';
      go.disabled = !sdk;
      go.title = sdk ? 'Centraliza o mapa e fecha esta janela.' : 'SDK do WME indisponível.';
      go.onclick = () => goToContext(ctx);
    }

    const images = (Array.isArray(data.anexos) ? data.anexos : [])
      .filter(anexo => /^[a-f0-9]{40}\.(jpg|png|webp)$/.test(String(anexo.nome)));

    if (images.length) {
      const section = el('div', null, body, 't-sec');

      el('h4', 'Anexos (' + images.length + ')', section);

      const gallery = el('div', null, section, 't-files');

      for (const anexo of images) {
        const figure = el('figure', null, gallery);
        const image = el('img', null, figure);
        const caption = el('small', anexo.campo || 'Anexo', figure);

        image.alt = 'Anexo ' + (anexo.campo || '');

        apiBlob('/solicitacoes/' + encodeURIComponent(String(data.id)) + '/anexos/' + anexo.nome)
          .then(blob => {
            // Detalhe fechado ou trocado durante o download: não cria URL que ninguém vai liberar.
            if (String(tratarDetailId) !== String(data.id)) return;

            const typed = blob.type ? blob : blob.slice(0, blob.size, anexo.mime || 'image/png');
            const url = URL.createObjectURL(typed);

            tratarUrls.push(url);
            image.src = url;
            image.onclick = () => window.open(url, '_blank', 'noopener');
          })
          .catch(() => { caption.textContent = 'Anexo indisponível'; });
      }
    }

    const comments = Array.isArray(data.comentarios) ? data.comentarios : [];
    const talk = el('div', null, body, 't-sec');

    el('h4', 'Comentários (' + comments.length + ')', talk);

    if (!comments.length) el('p', 'Nenhum comentário ainda.', talk, 'muted');

    const thread = el('div', null, talk, 't-thread');

    for (const comment of comments) {
      const message = el('div', null, thread, 't-msg' + (comment.interno ? ' interno' : ''));
      const who = el('div', null, message, 'who');

      el('strong', comment.autor || '—', who);
      el('span', fmtDateTime(comment.criadoEm), who);

      if (comment.interno) el('span', 'Interno', who, 't-pill');

      el('p', comment.texto || '', message);
    }

    const history = Array.isArray(data.historico) ? data.historico : [];

    if (history.length) {
      const section = el('div', null, body, 't-sec');

      el('h4', 'Histórico de status', section);

      const list = el('ol', null, section, 't-hist');

      for (const entry of history) {
        el(
          'li',
          fmtDateTime(entry.criadoEm) + ' — ' + (entry.de ? entry.de + ' → ' : '') + (entry.para || '—') +
            (entry.autor ? ' (' + entry.autor + ')' : '') + (entry.nota ? ': ' + entry.nota : ''),
          list
        );
      }
    }

    renderTratarActions(body, data);
  }

  function renderTratarActions(parent, data) {
    const wrap = el('div', null, parent, 't-actions');

    // Responder
    const reply = el('div', null, wrap, 't-sec');

    el('h4', 'Responder', reply);

    const message = el('textarea', null, reply);

    message.rows = 4;
    message.maxLength = 2000;
    message.placeholder = 'Escreva a mensagem…';
    message.setAttribute('aria-label', 'Mensagem');

    const internalLabel = el('label', null, reply, 'choice');
    const internal = el('input', null, internalLabel);

    internal.type = 'checkbox';
    internalLabel.append(document.createTextNode(' Nota interna (só a equipe vê; não envia e-mail)'));
    el('small', 'Comentários públicos enviam e-mail ao solicitante.', reply, 'muted');

    const send = el('button', 'Enviar comentário', reply, 'primary');

    send.type = 'button';
    send.style.marginTop = '10px';
    send.onclick = async () => {
      const text = message.value.trim();

      if (!text) {
        notice('Escreva uma mensagem.', 'error');
        message.focus();
        return;
      }

      if (tratarBusy) {
        notice('Aguarde a operação terminar.');
        return;
      }

      tratarBusy = true;
      send.disabled = true;

      try {
        await api('POST', '/tratativa/' + encodeURIComponent(String(data.id)) + '/comentarios', { mensagem: text, interno: internal.checked });
        notice('Comentário enviado.', 'success');
        await openTratar(data.id, { keepScroll: true });
      } catch (error) {
        handleTratarError(error);
      } finally {
        tratarBusy = false;
        send.disabled = false;
      }
    };

    // Status
    const change = el('div', null, wrap, 't-sec');

    el('h4', 'Alterar status', change);

    const options = Array.isArray(data.acoes?.statusPermitidos) ? data.acoes.statusPermitidos : [];

    if (data.acoes?.bloqueio) el('p', data.acoes.bloqueio, change, 't-block');

    const select = el('select', null, change);

    select.setAttribute('aria-label', 'Novo status');
    el('option', 'Escolher novo status…', select).value = '';

    for (const option of options) el('option', option.label, select).value = option.value;

    const note = el('textarea', null, change);

    note.rows = 3;
    note.maxLength = 2000;
    note.placeholder = 'Nota para o solicitante (opcional)';
    note.setAttribute('aria-label', 'Nota do status');
    el('small', 'Mudanças de status enviam e-mail ao solicitante.', change, 'muted');

    const apply = el('button', 'Aplicar status', change, 'primary');

    apply.type = 'button';
    apply.style.marginTop = '10px';
    apply.disabled = !options.length;
    apply.onclick = async () => {
      const next = select.value;

      if (!next) {
        notice('Escolha o novo status.', 'error');
        select.focus();
        return;
      }

      const label = options.find(option => option.value === next)?.label || next;

      if (STATUS_FINAIS.includes(next) && !(await confirmDialog(
        'Confirmar status',
        'Marcar a solicitação #' + data.id + ' como “' + label + '”? O solicitante será avisado por e-mail.',
        'Confirmar'
      ))) {
        return;
      }

      if (tratarBusy) {
        notice('Aguarde a operação terminar.');
        return;
      }

      tratarBusy = true;
      apply.disabled = true;

      try {
        await api('POST', '/tratativa/' + encodeURIComponent(String(data.id)) + '/status', { status: next, nota: note.value.trim() });
        notice('Status atualizado para “' + label + '”.', 'success');
        await openTratar(data.id, { keepScroll: true });
        refreshTratarResumo();
      } catch (error) {
        handleTratarError(error);
      } finally {
        tratarBusy = false;
        apply.disabled = false;
      }
    };
  }

  function showMineList() {
    openDetailId = null;
    detailCard.hidden = true;
    mineCard.hidden = false;
    detailTitle.textContent = 'Minhas solicitações';
    detailBody.replaceChildren();
    renderMine();
  }

  async function showStatus(id) {
    currentTab = 'mine';
    openDetailId = id;
    markRead(id).catch(() => {});
    mineCard.hidden = true;
    detailCard.hidden = false;
    detailTitle.textContent = 'Solicitação #' + id;
    detailBody.replaceChildren(el('p', 'Carregando detalhes…', null, 'muted'));

    try {
      const data = await api(
        'GET',
        '/solicitacoes/' + encodeURIComponent(id) + '/status'
      );

      // Modal fechado ou outro detalhe aberto durante o carregamento: descarta o resultado.
      if (!modalOpen || String(openDetailId) !== String(id)) return;

      detailBody.replaceChildren();

      el(
        'p',
        (data.statusLabel || data.status || '—') + ' · ' +
        new Date(data.criadaEm).toLocaleString(),
        detailBody,
        'muted'
      );

      const url = requestUrl(data);

      if (url) {
        const link = el('a', 'Abrir no ToolboxWaze ↗', detailBody, 'tw-detail-link');
        link.href = url;
        link.target = '_blank';
        link.rel = 'noopener noreferrer';
      }

      el('h3', 'Comentários públicos', detailBody);

      if (!data.comentarios?.length) {
        el('p', 'Sem comentários públicos ainda.', detailBody, 'muted');
      } else {
        for (const comment of data.comentarios) {
          const item = el('article', null, detailBody, 'tw-comment');

          el('strong', comment.autor || 'Autor', item);
          el('small', ' · ' + new Date(comment.criadoEm).toLocaleString(), item);
          el('p', comment.texto, item);
        }
      }
    } catch (error) {
      if (!modalOpen || String(openDetailId) !== String(id)) return;

      detailBody.replaceChildren(el('p', error.message, null, 'error-text'));
      authLost(error);
    }
  }

  const MINE_FILTERS = [
    ['all', 'Todas'],
    ['news', 'Com novidades'],
    ['open', 'Abertas'],
    ['pending', 'Pendentes'],
    ['done', 'Concluídas'],
    ['rejected', 'Recusadas']
  ];

  function plain(value) {
    return String(value ?? '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
  }

  function statusClassOf(item) {
    const statusKey = String(item.statusLabel || item.status || '').toLowerCase();

    return statusKey.includes('conclu') || statusKey.includes('resolvid')
      ? 'done'
      : statusKey.includes('recus') || statusKey.includes('rejeit')
        ? 'rejected'
        : statusKey.includes('pend') || statusKey.includes('aguard')
          ? 'pending'
          : 'open';
  }

  function matchesMine(item) {
    if (mineFilter === 'news') {
      if (!Object.hasOwn(unread, String(item.id))) return false;
    } else if (mineFilter !== 'all' && statusClassOf(item) !== mineFilter) {
      return false;
    }

    const query = plain(mineQuery).trim().replace(/^#/, '');

    if (!query) return true;

    return plain([item.id, item.formulario, item.tipoLabel, item.statusLabel, item.status].filter(Boolean).join(' ')).includes(query);
  }

  function updateChips() {
    if (!mineUi) return;

    const counts = { all: mineItems.length, news: 0, open: 0, pending: 0, done: 0, rejected: 0 };

    for (const item of mineItems) {
      counts[statusClassOf(item)]++;
      if (Object.hasOwn(unread, String(item.id))) counts.news++;
    }

    mineUi.chips.replaceChildren();

    for (const [key, label] of MINE_FILTERS) {
      if (key !== 'all' && key !== mineFilter && counts[key] === 0) continue;

      const chip = el('button', label, mineUi.chips, 'chip');

      chip.type = 'button';
      chip.dataset.key = key;
      chip.setAttribute('aria-pressed', String(mineFilter === key));
      el('span', String(counts[key]), chip, 'n');

      chip.onclick = () => {
        mineFilter = key;
        updateChips();
        mineUi.chips.querySelector('[data-key="' + key + '"]')?.focus();
        drawMine();
      };
    }

    mineUi.markAll.hidden = unreadCount() === 0;
  }

  function buildMineToolbar() {
    const tools = el('div', null, mineList, 'mine-tools');
    const search = el('input', null, tools, 'mine-search');

    search.type = 'search';
    search.placeholder = 'Buscar por número, tipo ou status…';
    search.setAttribute('aria-label', 'Buscar nas minhas solicitações');
    search.value = mineQuery;

    // Debounce: refaz o filtro e reconstrói a tabela só depois que a pessoa para de digitar.
    search.oninput = () => {
      mineQuery = search.value;
      clearTimeout(mineSearchTimer);
      mineSearchTimer = setTimeout(() => {
        mineSearchTimer = null;
        drawMine();
      }, SEARCH_DEBOUNCE_MS);
    };

    const chips = el('div', null, tools, 'mine-chips');

    chips.setAttribute('role', 'group');
    chips.setAttribute('aria-label', 'Filtrar por status');

    const markAll = el('button', 'Marcar todas como lidas', tools, 'chip link');

    markAll.type = 'button';
    markAll.onclick = () => markAllRead();

    const host = el('div', null, mineList);

    mineUi = { search, chips, markAll, host };
    updateChips();
  }

  const MINE_COLUMNS = ['ID', 'Tipo de solicitação', 'Status', 'Data', 'Ações'];

  function buildMineRow(item) {
    const url = requestUrl(item);
    const row = el('tr', null, null);
    const isNew = Object.hasOwn(unread, String(item.id));

    row.dataset.id = String(item.id);
    row.classList.toggle('has-news', isNew);

    el('td', '#' + item.id, row);
    el('td', item.formulario || item.tipoLabel || 'Solicitação', row);

    const statusCell = el('td', null, row);
    const statusText = item.statusLabel || item.status || '';

    el('span', statusText || '—', statusCell, 'mine-status ' + statusClassOf(item));

    if (isNew) el('span', 'Novo', statusCell, 'news-pill');

    const date = new Date(item.criadaEm);

    el('td', Number.isNaN(date.getTime()) ? '—' : date.toLocaleDateString(), row);

    const actions = el('td', null, row, 'actions');
    const details = el('button', 'Detalhes', actions);

    details.onclick = () => showStatus(item.id);

    if (url) {
      const link = el('a', 'Abrir', actions);

      link.href = url;
      link.target = '_blank';
      link.rel = 'noopener noreferrer';
      link.title = 'Abrir solicitação #' + item.id + ' no ToolboxWaze';
      link.addEventListener('click', () => { markRead(item.id).catch(() => {}); });
    }

    if (templates[String(item.id)]) {
      const reuse = el('button', 'Usar como modelo', actions);

      reuse.title = 'Abrir um formulário novo com as respostas desta solicitação';
      reuse.onclick = () => useTemplate(item.id);
    }

    Array.from(row.children).forEach((cell, index) => { cell.dataset.label = MINE_COLUMNS[index]; });
    details.setAttribute('aria-label', 'Ver detalhes da solicitação #' + item.id);

    return row;
  }

  // Filtra a lista inteira, mas só coloca no DOM RENDER_BATCH linhas por vez;
  // "Mostrar mais" acrescenta o próximo lote sem reconstruir o que já está na tela.
  function drawMine() {
    if (!mineUi) return;

    const rows = mineItems.filter(matchesMine);

    mineUi.host.replaceChildren();

    if (!rows.length) {
      const empty = el('div', null, mineUi.host, 'mine-empty');
      const clear = el('button', 'Limpar filtros', null);

      el('p', 'Nenhuma solicitação encontrada com esses filtros.', empty);
      empty.append(clear);
      clear.type = 'button';
      clear.onclick = () => {
        mineFilter = 'all';
        mineQuery = '';
        mineUi.search.value = '';
        updateChips();
        drawMine();
      };

      return;
    }

    const table = el('table', null, mineUi.host, 'table');
    const caption = el('caption', null, table);
    const thead = el('thead', null, table);
    const headRow = el('tr', null, thead);

    MINE_COLUMNS.forEach(label => {
      el('th', label, headRow).scope = 'col';
    });

    const tbody = el('tbody', null, table);
    let rendered = 0;
    let more = null;

    const updateCaption = () => {
      caption.textContent = 'Minhas solicitações · ' + (
        rendered < rows.length
          ? 'mostrando ' + rendered + ' de ' + rows.length
          : rows.length === mineItems.length ? rows.length + ' na lista' : rows.length + ' de ' + mineItems.length
      );
    };

    const renderBatch = () => {
      const end = Math.min(rows.length, rendered + RENDER_BATCH);
      const fragment = document.createDocumentFragment();

      for (const item of rows.slice(rendered, end)) fragment.append(buildMineRow(item));

      tbody.append(fragment);
      rendered = end;
      updateCaption();

      if (rendered >= rows.length) {
        more?.remove();
        more = null;
        return;
      }

      if (!more) {
        more = el('button', null, mineUi.host, 'chip');
        more.type = 'button';
        more.style.margin = '12px 18px';
        more.onclick = renderBatch;
      }

      more.textContent = 'Mostrar mais (' + (rows.length - rendered) + ' restantes)';
    };

    renderBatch();
  }

  async function renderMine() {
    const seq = ++mineSeq;

    mineList.replaceChildren(el('p', 'Carregando…', null, 'muted'));

    try {
      await ensureUnread();

      const [data] = await Promise.all([api('GET', '/solicitacoes'), loadTemplates()]);

      // Modal fechado (ou nova chamada em curso) durante o carregamento: descarta o resultado.
      if (seq !== mineSeq || !modalOpen) return;

      mineItems = Array.isArray(data.solicitacoes) ? data.solicitacoes : [];
      mineList.replaceChildren();

      if (!mineItems.length) {
        mineUi = null;
        el('p', 'Você ainda não enviou solicitações.', mineList, 'muted');
        return;
      }

      buildMineToolbar();
      drawMine();
    } catch (error) {
      if (seq !== mineSeq || !modalOpen) return;

      mineUi = null;
      mineList.replaceChildren(el('p', error.message, null, 'error-text'));
      authLost(error);
    }
  }

  async function loadMine() {
    mineCard.hidden = !mineCard.hidden;

    if (mineCard.hidden) return;

    await renderMine();
  }

  function saveNow() {
    if (!identity || !definition) return Promise.resolve();

    clearTimeout(saveTimer);

    return store.set('tw3_draft_' + String(identity.id) + '_' + definition.slug, {
      answers: structuredClone(answers),
      context,
      updatedAt: Date.now()
    });
  }

  async function result(data) {
    if (!data.solicitacao?.id) {
      throw Object.assign(new Error('Resposta sem identificador de solicitação.'), { uncertain: true });
    }

    applySubmissionCooldown(data);
    unresolved = null;
    await store.del('tw3_pending');

    notice('Solicitação #' + data.solicitacao.id + ' criada com sucesso.', 'success');

    if (data.solicitacao.url) {
      try {
        const url = new URL(data.solicitacao.url, BASE);

        if (url.origin === BASE) {
          const link = el('a', ' Abrir no ToolboxWaze', status);
          link.href = url.href;
          link.target = '_blank';
          link.rel = 'noopener noreferrer';
        }
      } catch {}
    }

    // Rascunho persistido é apagado logo após a confirmação do envio.
    if (definition) {
      await store.del(await draftKey());
    }

    clearTimeout(saveTimer);
    saveTimer = null;
    answers = {};
    files = {};
    dirty = false;
    duplicateCache.clear();

    // renderFields libera as pré-visualizações (revokePreviews) e descarta os anexos da memória.
    renderFields();
    draftNote.textContent = 'Enviado. Anexos e rascunho removidos.';
  }

  async function send() {
    if (cooldownRemaining() > 0 || busy || !identity || !definition || !definition.campos?.length || unresolved) return;

    renderFields();

    const errors = validate();

    if (Object.keys(errors).length) {
      for (const [key, message] of Object.entries(errors)) {
        fieldError(key, message);
      }

      notice('Revise os campos destacados.', 'error');
      fieldArea.querySelector('.bad')?.focus();
      return;
    }

    const segmentId = context?.objetos?.find(object => object.type === 'segment')?.id;

    if (segmentId) {
      const duplicateKey = definition.slug + ':' + String(segmentId);
      const cachedAt = duplicateCache.get(duplicateKey);

      // Já verificado há pouco e sem duplicata: não repete a consulta (ex.: reenvio após erro de validação).
      if (!(cachedAt && Date.now() - cachedAt < DUPLICATE_CACHE_MS)) {
        busy = true;
        updateBusy();
        notice('Verificando duplicatas…');

        let duplicate = null;

        try {
          duplicate = await api('POST', '/duplicatas', {
            formulario: definition.slug,
            segmentoId: String(segmentId)
          });
        } catch (error) {
          notice('Não foi possível verificar duplicatas: ' + error.message, 'error');
          busy = false;
          updateBusy();
          return;
        }

        busy = false;
        updateBusy();

        if (duplicate?.duplicada) {
          const url = duplicate.solicitacao?.url ? requestUrl(duplicate.solicitacao) : null;

          notice('Já existe uma solicitação recente para este segmento.' + (url ? ' Abra: ' + url : ''), 'error');
          return;
        }

        // Só resultados "sem duplicata" são guardados; limita o tamanho do cache.
        if (duplicateCache.size >= 20) duplicateCache.clear();
        duplicateCache.set(duplicateKey, Date.now());
      }
    }

    const key = uid();

    const payload = {
      formulario: definition.slug,
      versaoFormulario: definition.versao,
      respostas: {},
      contexto: context,
      origem: 'wme-userscript',
      scriptVersion: VERSION,
      clientRequestId: key
    };

    for (const field of definition.campos) {
      if (visible(field) && field.tipo !== 'file' && answers[field.chave] !== undefined) {
        payload.respostas[field.chave] = field.tipo === 'number' && answers[field.chave] !== ''
          ? Number(answers[field.chave])
          : answers[field.chave];
      }
    }

    const body = new FormData();
    body.append('payload', JSON.stringify(payload));

    for (const field of definition.campos) {
      if (visible(field) && field.tipo === 'file') {
        for (const file of files[field.chave] || []) {
          body.append('anexos[' + field.chave + '][]', file, file.name);
        }
      }
    }

    // Avaliado antes de result() zerar os anexos.
    const hadAttachments = Object.values(files).some(list => list.length);

    busy = true;
    unresolved = {
      key,
      accountId: identity.id,
      createdAt: Date.now(),
      formulario: definition.slug
    };

    try {
      await store.set('tw3_pending', unresolved);
      updateBusy();
      notice('Enviando… Não feche o navegador.');

      const submissionStart = performance.now();
      const data = await api('POST', '/solicitacoes', body);

      try {
        await saveTemplate(data, payload);
      } catch (error) {
        warn('Modelo:', error.message);
      }

      const formSlug = definition?.slug || '';

      await result(data);

      trackEvent('request_created', {
        form_slug: formSlug,
        has_attachments: hadAttachments,
        duration_ms: Math.round(performance.now() - submissionStart)
      });
    } catch (error) {
      trackEvent('request_failed', {
        form_slug: definition?.slug || '',
        http_status: error.status || '',
        error_code: error.codigo || ''
      });
      if (error.status && error.status >= 400 && error.status < 500 && error.status !== 409) {
        unresolved = null;
        await store.del('tw3_pending');
      }

      notice(error.message + (unresolved ? '\nNão repita o envio. Consulte o resultado.' : ''), 'error');

      for (const [key, message] of Object.entries(error.errors || {})) {
        fieldError(key, Array.isArray(message) ? message.join(' ') : String(message));
      }

      if (error.codigo === 'formulario_desatualizado' && definition) {
        const slug = definition.slug;

        busy = false;
        await saveNow();
        await choose(slug);
        notice('O formulário foi atualizado. Revise os campos e envie novamente.', 'error');
      } else {
        authLost(error);
      }
    } finally {
      busy = false;
      updateBusy();
    }
  }

  async function checkPending() {
    if (busy || !unresolved) return;

    if (!identity || String(identity.id) !== String(unresolved.accountId)) {
      notice('Conecte a conta usada no envio pendente.', 'error');
      return;
    }

    busy = true;
    updateBusy();

    try {
      const data = await api('GET', '/envios/' + encodeURIComponent(unresolved.key));

      if (data.estado === 'concluido') {
        await result(data);
      } else if (data.estado === 'nao_criado') {
        unresolved = null;
        await store.del('tw3_pending');
        notice('O servidor confirmou que a solicitação não foi criada. Você pode enviar novamente.');
      } else {
        notice('Envio ainda em processamento. Consulte novamente em instantes.');
      }
    } catch (error) {
      notice('Não foi possível confirmar: ' + error.message, 'error');
    } finally {
      busy = false;
      updateBusy();
    }
  }

  // Ao fechar a janela: libera da memória tudo o que só serve para exibir telas
  // (imagens, detalhes, listas filtradas). Ficam o essencial para o polling de notificações
  // (contador de não lidas, cursor) e o rascunho ativo (respostas e anexos do formulário).
  function releaseModalMemory() {
    revokePreviews();
    fieldArea.replaceChildren();

    clearTimeout(mineSearchTimer);
    mineSearchTimer = null;
    mineSeq++;
    openDetailId = null;
    mineItems = [];
    mineUi = null;
    templates = {};
    mineList.replaceChildren();
    detailBody.replaceChildren();
    detailCard.hidden = true;

    tratarSeq++;
    tratarDetailId = null;
    clearTratarUrls();
    tratar.items = [];
    tratar.total = 0;
    tratar.pagina = 1;
    tratar.temMais = false;
    tratarUi = null;
    tratarList.replaceChildren();
    tratarDetailBody.replaceChildren();
    tratarDetail.hidden = true;
  }

  function open() {
    previousFocus = document.activeElement;
    modalOpen = true;
    overlay.hidden = false;

    // Leitura de localização sob demanda: só agora, ao abrir o formulário.
    refreshGeo(true);

    trackEvent('modal_open', {
      connection_state: conn,
      selection_count: selection().length
    });

    if (!context && sdk) {
      context = collect();
      summary.textContent = summarize();
    }

    prefillNick();

    // Os campos foram descartados ao fechar; reconstrói a partir de respostas e anexos mantidos.
    if (definition) renderFields();

    // Reconstrói a aba atual (listas de Minhas solicitações / Tratativa são recarregadas).
    applyView();

    if (conn === 'ativo') {
      // Já conectado em segundo plano: só garante o poll e atualiza as novidades agora.
      startAlertPoll();
      checkAlerts().catch(() => {});
    } else if (!busy) {
      // Conexão automática ainda não terminou (ou falhou): tenta já, mostrando o progresso.
      clearTimeout(autoTimer);
      autoTimer = null;
      boot();
    }

    ensureUnread().catch(() => {});

    closeButton.focus();
    updateBusy();
  }

  function close() {
    if (busy) {
      notice('Aguarde a operação terminar.');
      return;
    }

    if (dirty) scheduleSave();

    overlay.hidden = true;
    modalOpen = false;
    clearTimeout(cooldownTick);
    cooldownTick = null;
    stopPoll();
    // O poll de alterações continua com o modal fechado: é ele que gera as notificações.
    releaseModalMemory();
    previousFocus?.focus();

    trackEvent('modal_closed');

    // Conexão ainda pendente de confirmação ou com erro: o fechamento não derruba a reconexão.
    if (token && conn === 'erro') scheduleAutoConnect();
  }

  fab.onclick = open;
  closeButton.onclick = close;
  footerClose.onclick = close;
  accountDisconnect.onclick = () => disconnect(true);
  tabForm.onclick = () => showTab('form');
  tabMine.onclick = () => showTab('mine');
  tabTratar.onclick = () => showTab('tratar');
  tratarBack.onclick = () => showTratarList();
  tabSettings.onclick = () => showTab('settings');

  registerButton.onclick = register;

  verifyButton.onclick = async () => {
    await boot(true);

    if (conn === 'pendente') {
      notice('Ainda aguardando a confirmação do e-mail.');
    }
  };

  resendButton.onclick = resend;
  changeButton.onclick = () => disconnect(false);
  disconnectButton.onclick = () => disconnect(true);
  retryButton.onclick = () => {
    clearTimeout(autoTimer);
    autoTimer = null;
    autoAttempts = 0;
    boot();
  };
  analyticsButton.disabled = true;

  refresh.onclick = async () => {
    if (dirty && !(await confirmDialog(
      'Atualizar contexto',
      'Atualizar o contexto do WME? Campos já preenchidos serão preservados.',
      'Atualizar'
    ))) return;

    capture();
  };

  copyButton.onclick = async () => {
    try {
      await navigator.clipboard.writeText(JSON.stringify(context, null, 2));
      notice('Contexto copiado.');
    } catch {
      notice('O navegador bloqueou a cópia.', 'error');
    }
  };

  sendButton.onclick = send;
  checkButton.onclick = checkPending;

  clearButton.onclick = async () => {
    if (!definition || !(await confirmDialog(
      'Apagar rascunho',
      'Apagar o rascunho deste formulário?',
      'Apagar'
    ))) return;

    clearTimeout(saveTimer);
    await store.del(await draftKey());

    answers = {};
    files = {};
    dirty = false;

    prefill();
    renderFields();
    draftNote.textContent = 'Rascunho limpo.';
  };

  overlay.addEventListener('click', event => {
    if (event.target === overlay) close();
  });

  function modalKeydown(event) {
    if (event.key === 'Escape') {
      event.preventDefault();
      close();
      return;
    }

    if (event.key === 'Enter' && (event.ctrlKey || event.metaKey)) {
      event.preventDefault();

      if (event.isComposing || event.repeat) return;

      const path = event.composedPath();

      if (path.includes(registerCard)) {
        register();
        return;
      }

      if (path.includes(settings)) return;

      if (!sendButton.disabled) send();

      return;
    }

    if (event.key === 'Tab') {
      const nodes = Array.from(dialog.querySelectorAll('button,a,input,select,textarea'))
        .filter(node => !node.disabled && node.getClientRects().length);

      const first = nodes[0];
      const last = nodes.at(-1);
      const active = root.activeElement;

      if (!nodes.length) {
        event.preventDefault();
        return;
      }

      if (event.shiftKey && (active === first || !dialog.contains(active))) {
        event.preventDefault();
        last.focus();
      } else if (!event.shiftKey && (active === last || !dialog.contains(active))) {
        event.preventDefault();
        first.focus();
      }
    }
  }

  function shieldKeyboard(event) {
    if (overlay.hidden) return;

    if (
      !dialog.contains(root.activeElement) &&
      event.type === 'keydown' &&
      event.key.length === 1 &&
      !event.ctrlKey &&
      !event.metaKey &&
      !event.altKey
    ) {
      closeButton.focus();
    }

    if (event.type === 'keydown') modalKeydown(event);

    event.stopImmediatePropagation();
    event.stopPropagation();
  }

  document.addEventListener('visibilitychange', () => {
    updateBusy();

    if (document.hidden) {
      // Último envio de telemetria antes de a aba ficar oculta; depois nada é enviado até voltar.
      flushTelemetry();
      // O poll de alterações segue (mais espaçado); só o poll de confirmação de e-mail para.
      stopPoll();
      return;
    }

    // Aba voltou ao foco: aplica o que foi adiado enquanto estava oculta.
    if (uiDirty) {
      uiDirty = false;
      updateTabBadge();
      markUnreadRows();
    }

    if (telemetryQueue.length) scheduleTelemetryFlush();

    if (conn === 'pendente' && modalOpen) startPoll();

    if (conn === 'ativo') {
      startAlertPoll();
      checkAlerts().catch(() => {});
      refreshTratarResumo().catch(() => {});
    } else if (token && (conn === 'erro' || conn === 'carregando')) {
      autoAttempts = 0;
      autoConnect();
    }
  });

  // Voltou a internet: reconecta/verifica na hora, sem esperar o próximo ciclo.
  window.addEventListener('online', () => {
    if (!token || document.hidden) return;

    alertFailures = 0;

    if (conn === 'ativo') {
      checkAlerts().catch(() => {});
    } else if (conn === 'erro' || conn === 'carregando') {
      autoAttempts = 0;
      autoConnect();
    }
  });

  // Sincroniza entre abas do WME: conectar ou desconectar em uma reflete nas outras.
  try {
    GM_addValueChangeListener(TOKEN_KEY, (name, oldValue, newValue, remote) => {
      if (!remote) return;

      if (newValue && newValue !== token) {
        token = newValue;
        autoAttempts = 0;
        autoConnect(true);
      } else if (!newValue && token) {
        (async () => {
          stopPoll();
          stopAlertPoll();
          clearTimeout(autoTimer);
          autoTimer = null;
          await dropToken();
          setConn('registro');
        })().catch(error => warn('Sincronização de token:', error.message));
      }
    });
  } catch (error) {
    warn('Listener de token indisponível:', error.message);
  }

  for (const type of ['keydown', 'keypress', 'keyup']) {
    window.addEventListener(type, shieldKeyboard, { capture: true });
  }

  document.addEventListener('paste', handlePaste, true);

  PAGE.twDiagnostico = () => {
    const diagnostics = {
      version: VERSION,
      launcher: permalinkLauncher.diagnostic(),
      sdk: Boolean(sdk),
      conn,
      connected: Boolean(identity),
      form: definition?.slug,
      selected: selection().length,
      pending: Boolean(unresolved),
      modalOpen: !overlay.hidden,
      alertPoll: alertPollRunning,
      alertLeader: Boolean(alertLeaderRelease),
      alertFailures,
      autoConnectAttempts: autoAttempts,
      geo: geoCache
    };

    log(diagnostics);

    return diagnostics;
  };

  PAGE.twTestarApi = async () => {
    try {
      const data = await api('GET', '/bootstrap');
      log('API respondeu JSON:', data);

      return data;
    } catch (error) {
      warn('API falhou:', error.status || '', error.codigo || '', error.message);

      return error.message;
    }
  };

  log('Interface carregada', VERSION);
  showTab('form');
  updateAnalyticsButton();
  trackEvent('script_initialized', {
    connection_state: conn,
    sdk_ready: Boolean(sdk)
  });

  // Reconecta em segundo plano se este navegador já foi conectado antes. Não depende do SDK
  // do WME nem do modal: a conexão e as notificações ficam ativas desde o carregamento.
  // Com a aba oculta, a tentativa espera a aba voltar ao foco (handler de visibilidade).
  if (token) autoConnect();
  else setConn('registro');

  try {
    for (let attempt = 0; attempt < 200; attempt++) {
      if (PAGE.SDK_INITIALIZED && typeof PAGE.getWmeSdk === 'function') break;

      if (attempt === 199) {
        throw new Error('SDK indisponível após 60 segundos.');
      }

      await new Promise(resolve => setTimeout(resolve, 300));
    }

    await PAGE.SDK_INITIALIZED;

    sdk = PAGE.getWmeSdk({
      scriptId: 'toolboxwaze-solicitacoes',
      scriptName: 'Comunidade BR — Solicitações'
    });

    if (!sdk.State.isReady()) {
      await sdk.Events.once({ eventName: 'wme-ready' });
    }

    // Contexto e localização são lidos sob demanda (ao abrir o formulário), não na carga.
    // Se a janela já foi aberta antes de o SDK ficar pronto, captura agora.
    if (modalOpen) {
      context = collect();
      summary.textContent = summarize();
      refreshGeo(true);
    }

    prefillNick();

    sdk.Events.on({
      eventName: 'wme-selection-changed',
      eventHandler: () => {
        // Sem leitura de localização aqui: ela só acontece ao abrir o formulário ou ao enviar telemetria.
        const count = selection().length;

        fabLabel.textContent = 'Formulário de solicitações BR' + (count ? ' (' + count + ')' : '');

        if (!overlay.hidden) {
          contextNotice.textContent = 'A seleção pode ter mudado. Use Atualizar para recapturar.';
        }
      }
    });

    permalinkLauncher.refresh();
    log('SDK pronto');
  } catch (error) {
    summary.textContent = 'SDK indisponível. Preenchimento manual disponível.';
    warn(error.message);
  }
})();
