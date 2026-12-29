/* i18n.js: the page's words in Chinese, English and Spanish. t(key, vars) gives the word in the chosen
 * language ({name} in it is filled from vars); elements carrying data-i18n (text), data-i18n-ph
 * (placeholder) or data-i18n-title (title) are filled by applyI18n(). The choice is kept in the browser. */
(function (global) {
  "use strict";
  const D = {
    "app.search": ["搜索 Agent", "Search agents", "Buscar agentes"],
    "f.all": ["全部", "All", "Todos"], "f.working": ["工作中", "Working", "Activos"], "f.blocked": ["等待", "Waiting", "Espera"],
    "f.idle": ["空闲", "Idle", "Inactivos"], "f.done": ["完成", "Done", "Hechos"], "f.finished": ["已结束", "Ended", "Cerrados"],
    "st.working": ["工作中", "Working", "Trabajando"], "st.idle": ["空闲", "Idle", "Inactivo"], "st.done": ["完成", "Done", "Hecho"],
    "st.blocked": ["等待中", "Waiting", "Esperando"], "st.error": ["错误", "Error", "Error"], "st.shell": ["终端", "Terminal", "Terminal"], "st.finished": ["已结束", "Ended", "Finalizado"],
    "bk.permission": ["需要权限", "Needs permission", "Necesita permiso"], "bk.question": ["有待回答", "Has a question", "Tiene una pregunta"], "bk.auth": ["需要登录", "Needs sign-in", "Necesita iniciar sesión"],
    "grp.shell": ["终端", "Terminals", "Terminales"],
    "list.none": ["没有符合条件的 Agent", "No matching agents", "Ningún agente coincide"],
    "list.empty": ["herdr-core 里还没有终端", "No terminals in herdr-core yet", "Aún no hay terminales en herdr-core"],
    "list.down": ["herdr-core 不可用", "herdr-core is unavailable", "herdr-core no está disponible"],
    "side.collapse": ["收起侧栏", "Collapse sidebar", "Contraer barra lateral"], "side.expand": ["展开侧栏", "Expand sidebar", "Expandir barra lateral"],
    "side.foldAll": ["全部折叠 / 展开", "Fold / unfold all", "Plegar / desplegar todo"], "side.new": ["新建 Agent 或终端", "New agent or terminal", "Nuevo agente o terminal"],
    "welcome.p": ["选择左侧的 Agent 查看对话", "Pick an agent on the left to see its conversation", "Elige un agente a la izquierda para ver su conversación"],
    "view.chat": ["对话", "Chat", "Chat"], "view.term": ["终端", "Terminal", "Terminal"],
    "head.turn": ["第 {n} 轮", "turn {n}", "turno {n}"], "head.turns": ["对话轮次", "Turns", "Turnos"], "head.more": ["更多", "More", "Más"], "head.back": ["返回", "Back", "Atrás"],
    "on": ["开", "on", "sí"], "off": ["关", "off", "no"], "yes": ["是", "yes", "sí"], "no": ["否", "no", "no"],
    "menu.keep": ["Keep：{v}", "Keep: {v}", "Conservar: {v}"], "menu.rename": ["重命名…", "Rename…", "Renombrar…"], "menu.facts": ["详情", "Details", "Detalles"],
    "menu.copy": ["复制屏幕文本", "Copy screen text", "Copiar texto de la pantalla"], "menu.kill": ["结束进程", "Kill process", "Terminar proceso"], "menu.rm": ["从列表移除", "Remove from list", "Quitar de la lista"],
    "jump": ["回到最新", "Jump to latest", "Ir al final"],
    "term.opening": ["正在打开终端…", "Opening the terminal…", "Abriendo la terminal…"],
    "compose.ph": ["发消息给 {name}…", "Message {name}…", "Mensaje para {name}…"], "compose.ended": ["这个终端已结束", "This terminal has ended", "Esta terminal ha finalizado"],
    "compose.force": ["阻塞时仍发送", "Send while waiting", "Enviar aunque espere"], "compose.forceTip": ["Agent 在等待回答时，仍把这一行打进它的对话框", "Type the line into the agent's dialog even while it waits for an answer", "Escribe la línea en el diálogo del agente aunque esté esperando una respuesta"],
    "compose.history": ["历史", "History", "Historial"], "compose.historyTip": ["从终端读取的行数：可见画面之外，再往上读多少行（0–2000）。完整的历史轮次来自会话记录，不受它限制", "Lines read from the terminal above what it shows now (0–2000). Earlier turns come from the session record and do not depend on it", "Líneas leídas del terminal por encima de lo visible (0–2000). Los turnos anteriores vienen del registro de la sesión y no dependen de esto"],
    "compose.more": ["多读 100 行", "100 lines more", "100 líneas más"], "compose.less": ["少读 100 行", "100 lines fewer", "100 líneas menos"],
    "compose.stop": ["停止（按下 Agent 的停止键）", "Stop (press the agent's stop key)", "Detener (pulsa la tecla de parada del agente)"], "compose.queue": ["加入队列 ({key})", "Add to the queue ({key})", "Añadir a la cola ({key})"], "compose.phQueue": ["{name} 忙碌中，消息会排队…", "{name} is busy: messages wait in the queue…", "{name} está ocupado: los mensajes esperan en la cola…"],
    "queue.count": ["排队 {n} 条", "{n} queued", "{n} en cola"], "queue.next": ["Agent 空闲后依次发送", "Sent one by one when the agent is free", "Se envían uno a uno cuando el agente esté libre"], "queue.blocked": ["Agent 在等待回答，回答后继续", "The agent waits for an answer; the queue goes on after it", "El agente espera una respuesta; la cola sigue después"],
    "queue.paused": ["已暂停", "Paused", "En pausa"], "queue.pause": ["暂停", "Pause", "Pausar"], "queue.resume": ["继续", "Resume", "Reanudar"], "queue.failed": ["发送失败，已暂停：{e}", "Not sent, paused: {e}", "No enviado, en pausa: {e}"], "queue.unsure": ["已暂停：第一条可能已经送达，请先核对", "Paused: the first one may have arrived, check before resuming", "En pausa: el primero quizá llegó; compruébalo antes"],
    "queue.now": ["立即发送", "Send now", "Enviar ahora"], "queue.edit": ["修改", "Edit", "Editar"], "queue.drop": ["删除", "Delete", "Eliminar"],
    "compose.send": ["发送 ({key})", "Send ({key})", "Enviar ({key})"],
    "chat.older": ["加载更早的对话", "Load earlier turns", "Cargar turnos anteriores"], "chat.olderWait": ["正在加载更早的对话…", "Loading earlier turns…", "Cargando turnos anteriores…"], "chat.start": ["对话从这里开始", "The conversation starts here", "La conversación empieza aquí"],
    "chat.empty": ["屏幕上还没有对话", "No conversation on screen yet", "Aún no hay conversación en pantalla"],
    "chat.emptyHint": ["切换到「终端」查看原始文本", "Switch to Terminal to see the raw text", "Cambia a Terminal para ver el texto sin procesar"],
    "chat.recap": ["回顾", "Recap", "Resumen"], "chat.copy": ["复制", "Copy", "Copiar"], "chat.copied": ["已复制", "Copied", "Copiado"], "chat.copyCode": ["复制代码", "Copy code", "Copiar código"],
    "chat.lines": ["{n} 行", "{n} lines", "{n} líneas"], "chat.tools": ["{n} 次工具调用", "{n} tool calls", "{n} llamadas a herramientas"],
    "chat.process": ["工作过程", "Process", "Proceso"], "chat.working": ["正在处理", "Working", "Trabajando"], "chat.notes": ["{n} 段中间说明", "{n} notes", "{n} notas"],
    "chat.full": ["完整过程", "Full process", "Proceso completo"], "chat.brief": ["仅看结果", "Answers only", "Solo respuestas"], "set.chat": ["对话显示", "Chat shows", "El chat muestra"],
    "clear": ["清空", "Clear", "Borrar"],
    "note.incomplete": ["可能不完整", "may be incomplete", "puede estar incompleto"], "note.working": ["工作中只读当前屏", "screen only while working", "solo la pantalla mientras trabaja"], "note.fail": ["读取失败：{e}", "Read failed: {e}", "Error de lectura: {e}"],
    "turns.count": ["{n} 轮", "{n}", "{n}"], "turns.pick": ["选择一个 Agent 后，这里列出它的每一轮对话，点击即可定位", "Pick an agent: each turn of its conversation is listed here, click one to jump to it", "Elige un agente: aquí se listan sus turnos; haz clic en uno para ir a él"],
    "turns.none": ["屏幕上还没有对话", "No conversation on screen yet", "Aún no hay conversación en pantalla"], "turns.earlier": ["较早的内容", "Earlier", "Anterior"],
    "turns.live": ["进行中…", "In progress…", "En curso…"], "turns.replies": ["{n} 段回复", "{n} replies", "{n} respuestas"], "turns.tools": ["{n} 次工具调用", "{n} tool calls", "{n} herramientas"],
    "turns.close": ["收起", "Hide", "Ocultar"],
    "usage.title": ["订阅额度", "Subscription usage", "Uso de la suscripción"], "usage.showAccounts": ["显示登录邮箱", "Show sign-in e-mails", "Mostrar correos de acceso"], "usage.hideAccounts": ["隐藏登录邮箱", "Hide sign-in e-mails", "Ocultar correos de acceso"], "usage.refresh": ["刷新", "Refresh", "Actualizar"],
    "usage.updNow": ["刚刚更新", "updated just now", "actualizado ahora"], "usage.upd": ["{a}前更新", "updated {a} ago", "actualizado hace {a}"],
    "usage.left": ["剩余 {p}", "{p} left", "quedan {p}"], "usage.reset": ["{t}后重置", "Resets in {t}", "Se reinicia en {t}"],
    "w.session": ["5 小时", "Session", "Sesión"], "w.day": ["每日", "Daily", "Diario"], "w.week": ["每周", "Weekly", "Semanal"], "w.month": ["每月", "Monthly", "Mensual"],
    "w.other": ["其他模型", "Other models", "Otros modelos"],
    "u.expired": ["{name} 的登录已过期，打开它即可续期", "{name}'s sign-in expired. Open {name} to renew it.", "La sesión de {name} caducó. Abre {name} para renovarla."],
    "u.rate_limited": ["{name} 要求放慢，显示的是上次的数字", "{name} asked to slow down. These are the last numbers.", "{name} pidió ir más despacio. Son las últimas cifras."],
    "u.failed": ["暂时连不上 {name}", "{name} could not be reached.", "No se pudo contactar con {name}."], "u.locked": ["服务器打不开保存登录的钥匙串", "The server cannot open the keychain holding this sign-in.", "El servidor no puede abrir el llavero con esta sesión."],
    "u.recorded": ["由 {by} 记录", "Recorded by {by}", "Registrado por {by}"], "u.stale": ["，可能已过时", ", may be out of date", ", puede estar desactualizado"],
    "u.noLimits": ["没有报告限额", "No limits reported", "No se informan límites"], "u.none": ["这台机器上没有找到已登录的订阅", "No signed-in subscriptions on this PC", "No hay suscripciones con sesión en este equipo"],
    "u.reading": ["读取中…", "Reading…", "Leyendo…"], "u.missing": ["{name}：需要安装 {cmd} 才能读取", "{name}: install {cmd} to read it", "{name}: instala {cmd} para leerlo"],
    "u.credits": ["额外额度", "Credits", "Créditos"], "u.unlimited": ["不限", "unlimited", "ilimitado"], "u.some": ["有", "some", "algunos"], "u.overage": ["超额用量", "Usage credits", "Uso adicional"],
    "u.resets": ["可用重置", "Limit resets", "Reinicios de límite"], "u.resetsLeft": ["剩 {n} 次", "{n} left", "quedan {n}"], "u.expires": ["{t}后过期", "Expires in {t}", "Caduca en {t}"],
    "u.fail": ["额度读取失败：{e}", "Could not read usage: {e}", "No se pudo leer el uso: {e}"],
    "time.m": ["{m}分", "{m}m", "{m}min"], "time.hm": ["{h}小时{m}分", "{h}h {m}m", "{h}h {m}min"], "time.dh": ["{d}天{h}小时", "{d}d {h}h", "{d}d {h}h"],
    "age.now": ["刚刚", "now", "ahora"], "age.m": ["{n}分", "{n}m", "{n}min"], "age.h": ["{n}时", "{n}h", "{n}h"], "age.d": ["{n}天", "{n}d", "{n}d"],
    "set.name": ["界面名称", "Name shown", "Nombre mostrado"], "set.title": ["设置", "Settings", "Ajustes"], "set.theme": ["主题", "Theme", "Tema"], "set.keys": ["发送按键", "Send with", "Enviar con"], "keys.enter": ["Shift+Enter 换行", "Shift+Enter starts a new line", "Shift+Enter: línea nueva"], "keys.other": ["Enter 换行", "Enter starts a new line", "Enter: línea nueva"], "set.lang": ["语言", "Language", "Idioma"],
    "theme.auto": ["跟随系统", "System", "Sistema"], "theme.light": ["日间", "Light", "Claro"], "theme.dark": ["夜间", "Dark", "Oscuro"], "theme.eye": ["护眼", "Eye care", "Descanso"],
    "new.title": ["新建 Agent 或终端", "New agent or terminal", "Nuevo agente o terminal"], "new.agent": ["启动", "Start", "Iniciar"], "new.shell": ["仅终端（不启动 Agent）", "Terminal only (no agent)", "Solo terminal (sin agente)"], "new.custom": ["自定义命令…", "Custom command…", "Comando personalizado…"],
    "new.cmd": ["自定义命令（按空格拆分）", "Custom command (split on spaces)", "Comando personalizado (separado por espacios)"], "new.cmdPh": ["例如 uv run my-agent --flag", "e.g. uv run my-agent --flag", "p. ej. uv run my-agent --flag"],
    "new.dir": ["目录", "Folder", "Carpeta"], "new.name": ["名称（可选）", "Name (optional)", "Nombre (opcional)"], "new.namePh": ["例如 论文审稿", "e.g. Paper review", "p. ej. Revisión del artículo"],
    "new.msg": ["第一条消息（可选）", "First message (optional)", "Primer mensaje (opcional)"], "new.msgPh": ["等 Agent 启动后自动发送", "Sent once the agent has started", "Se envía cuando el agente haya arrancado"],
    "new.notInstalled": ["（未安装）", " (not installed)", " (no instalado)"], "new.start": ["启动", "Start", "Iniciar"], "new.starting": ["启动中…", "Starting…", "Iniciando…"],
    "cancel": ["取消", "Cancel", "Cancelar"], "close": ["关闭", "Close", "Cerrar"], "save": ["保存", "Save", "Guardar"],
    "rename.title": ["重命名", "Rename", "Renombrar"], "rename.label": ["显示名称", "Display name", "Nombre visible"], "rename.hint": ["留空恢复默认名称", "Leave empty for the default name", "Déjalo vacío para usar el nombre por defecto"],
    "kill.title": ["结束进程", "Kill process", "Terminar proceso"], "kill.body": ["结束 {addr}（{name}）里运行的程序？这一步无法撤销。", "End the program running in {addr} ({name})? This cannot be undone.", "¿Terminar el programa de {addr} ({name})? No se puede deshacer."], "kill.ok": ["结束", "End it", "Terminar"],
    "t.sending": ["发送中…", "Sending…", "Enviando…"],
    "t.sent": ["已发送", "Sent", "Enviado"], "t.sentNoStart": ["已发送，但 Agent 没有开始工作", "Sent, but the agent did not start working", "Enviado, pero el agente no empezó a trabajar"],
    "t.blockedHint": ["Agent 正在等待回答：用上方按键回答，或打开「阻塞时仍发送」", "The agent is waiting for an answer: answer with the keys above, or turn on Send while waiting", "El agente espera una respuesta: responde con las teclas de arriba o activa Enviar aunque espere"],
    "t.renamed": ["已重命名", "Renamed", "Renombrado"], "t.resetName": ["已恢复默认名称", "Default name restored", "Nombre por defecto restaurado"], "t.killed": ["已结束进程，可在“已结束”里查看", "Process ended; find it under Ended", "Proceso terminado; está en Cerrados"],
    "t.removed": ["已移除", "Removed", "Quitado"], "t.keepOn": ["Keep 已开启", "Keep turned on", "Conservar activado"], "t.keepOff": ["Keep 已关闭", "Keep turned off", "Conservar desactivado"],
    "t.copied": ["已复制屏幕文本", "Screen text copied", "Texto copiado"], "t.copyFail": ["复制失败", "Copy failed", "No se pudo copiar"],
    "t.started": ["已在 {a} 启动", "Started in {a}", "Iniciado en {a}"], "t.needCmd": ["请填写命令", "Enter a command", "Escribe un comando"], "t.needDir": ["请填写目录", "Enter a folder", "Escribe una carpeta"],
    "t.pressed": ["已按下 {key}：{o}", "Pressed {key}: {o}", "Pulsado {key}: {o}"],
    "o.stopped": ["已停止", "stopped", "detenido"], "o.exited": ["程序已退出", "the program exited", "el programa salió"], "o.still_working": ["仍在工作", "still working", "sigue trabajando"], "o.unknown": ["程序不报告状态", "the program reports no state", "el programa no informa estado"],
    "f.addr": ["地址", "Address", "Dirección"], "f.agent": ["Agent", "Agent", "Agente"], "f.state": ["状态", "State", "Estado"], "f.turn": ["轮次", "Turn", "Turno"], "f.dir": ["目录", "Folder", "Carpeta"],
    "f.fg": ["前台", "Foreground", "Primer plano"], "f.pid": ["主进程", "Process", "Proceso"], "f.size": ["尺寸", "Size", "Tamaño"], "f.cmd": ["命令", "Command", "Comando"], "f.keep": ["Keep", "Keep", "Conservar"],
    "f.reported": ["已报告状态", "Reports its state", "Informa su estado"], "f.exit": ["退出", "Exit", "Salida"], "f.created": ["创建", "Created", "Creado"], "f.labels": ["标签", "Labels", "Etiquetas"], "f.model": ["模型", "Model", "Modelo"],
    "sb.online": ["{n} 个在线", "{n} online", "{n} en línea"], "sb.working": ["{n} 个工作中", "{n} working", "{n} trabajando"], "sb.waiting": ["{n} 个等待", "{n} waiting", "{n} esperando"],
    "sb.connected": ["已连接", "Connected", "Conectado"], "sb.reconnecting": ["重连中…", "Reconnecting…", "Reconectando…"], "sb.down": ["herdr-core 不可用", "herdr-core unavailable", "herdr-core no disponible"],
  };
  const LANGS = ["zh", "en", "es"];
  const LOCALE = { zh: "zh-CN", en: "en", es: "es" };
  let lang = "zh";
  try { lang = localStorage.getItem("samaritan.lang") || (navigator.language || "zh").slice(0, 2); } catch { /* private mode */ }
  if (!LANGS.includes(lang)) lang = "zh";

  function t(key, vars) {
    const row = D[key]; let s = row ? (row[LANGS.indexOf(lang)] ?? row[0]) : key;
    if (vars) s = s.replace(/\{(\w+)\}/g, (_, k) => (vars[k] ?? ""));
    return s;
  }
  function applyI18n(root = document) {
    document.documentElement.lang = LOCALE[lang];
    for (const el of root.querySelectorAll("[data-i18n]")) el.textContent = t(el.dataset.i18n);
    for (const el of root.querySelectorAll("[data-i18n-ph]")) el.placeholder = t(el.dataset.i18nPh);
    for (const el of root.querySelectorAll("[data-i18n-title]")) el.title = t(el.dataset.i18nTitle);
  }
  function setLang(next) {
    if (!LANGS.includes(next)) return;
    lang = next;
    try { localStorage.setItem("samaritan.lang", next); } catch { /* private mode */ }
    applyI18n();
  }
  global.i18n = { t, applyI18n, setLang, get lang() { return lang; }, get locale() { return LOCALE[lang]; }, LANGS };
  global.hcT = t;
})(window);
