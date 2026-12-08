const fs = require('node:fs');
const path = require('node:path');
// The customer-development bundle can be absent from a committed checkout.
// Keep the API and existing import tasks available, while marking robot tasks
// unavailable instead of implicitly publishing an untracked local directory.
const toolsFile = path.resolve(__dirname, '../../my-robot/tools.js');
const TOOLS = fs.existsSync(toolsFile) ? require(toolsFile).TOOLS : {};

const DEFAULT_ROOT = path.resolve(__dirname, '../../my-robot');
const COMMON = {
  group: '客户开发', params: [], supported: true,
  prerequisites: ['当前 TASK_ENV 的 ImportGenius MySQL 配置可用；名单、状态和操作历史保存在同库的 robot_ 表。', '已在 import-data 根目录安装依赖，服务端具备兼容的 Chrome、ChromeDriver。', '操作者已登录对应平台，浏览器调试端口 9222 可用。', '运行前核对名单、黑白名单及消息模板，并确认有权执行这些外部动作。'],
  limitations: ['页面选择器依赖当前平台界面，页面变化或登录失效会导致失败。', '流程结束不等于全名单完成；逐条已确认仅表示观察到平台提交证据，不表示消息已读、客户回复或邮件送达。', '终止不能撤回已经发生的关注、私信或邮件预约；结果不明确时请人工核对。', '强制结束进程可能留下磁盘锁，需要管理员核实没有任务运行后清理，服务不会自动抢锁。'],
};
const SOCIAL = {
  facebook: { label: 'Facebook', list: 'facebook/FBFriendLists.js', expand: 'facebook/FBApp.js', cap: 30 },
  instagram: { label: 'Instagram', list: 'ig/IGFriendLists.js', expand: 'ig/IGApp.js', cap: 25 },
  tiktok: { label: 'TikTok', list: 'tt/FollowingListWebAlls.js', expand: 'tt/TTWebApp.js', cap: 25 },
};

const TASKS = [{
  ...COMMON, id: 'robot.inspect', platform: 'tools', readOnly: true,
  name: '客户名单诊断｜查看 MySQL 名单规模、候选及历史标记冲突',
  description: '读取当前环境 MySQL 中的邮件、Facebook、Instagram、TikTok Web 与 Android 五组主名单，汇总候选、重复和历史标记冲突；不打开浏览器，不返回客户明细。首次读取会创建缺失表并按文件哈希导入旧名单。',
  sourceScript: '', batchLimit: null,
  inputs: ['当前环境 ImportGenius MySQL 配置和 robot_ 客户开发表；首次导入使用固定名单文件，不执行其中的 JavaScript。'],
  outputs: ['运行日志中的五组名单数量、候选和历史标记冲突汇总；不输出姓名、账号、链接或邮箱。'],
  steps: ['检查当前环境数据库；首次准备缺失表并幂等导入旧名单，保留原文件。', '读取 MySQL 当前名单，分别统计邮件三轮、社媒私信和 Web / Android 拓展候选。', '输出数量和历史冲突；本次诊断不启动关注、聊天或邮件预约。'],
  effects: ['正常诊断读取数据库；首次准备时会新增表、导入来源和历史保护记录，不重置业务状态，不连接外部平台。'],
  prerequisites: ['当前 TASK_ENV 的 ImportGenius MySQL 配置可连接；首次准备需创建 robot_ 表和导入记录的权限。'],
  limitations: ['候选数量按已有字段与历史保护筛选，不代表通过真实平台页面检查或达到有效客户标准。', '邮件三轮独立统计，不自动证明已完成上一轮。', '旧已处理标记会保留为历史保护，不能据此推断发送时间、正文、关注结果或送达。', '命令行 inspect --check / --dry-run 仅静态检查历史文件，不代表数据库当前进度。'],
}];

for (const [platform, config] of Object.entries(SOCIAL)) {
  const identity = platform === 'facebook' ? '主页链接' : platform === 'tiktok' ? '平台唯一账号名' : '账号名称';
  const filters = platform === 'tiktok'
    ? '选择有平台唯一账号名、未处理且未标记失效的来源种子，按关注数 / 粉丝数阈值和黑白名单筛选。'
    : platform === 'instagram'
      ? '选择有名称且可执行的来源种子，按人数阈值及黑白名单筛选关联账号。'
      : '选择有主页链接且可执行的来源种子，用黑白名单筛选关联账号。';
  TASKS.push({
    ...COMMON, id: `robot.${platform}.expand`, platform, readOnly: false,
    name: `${config.label}｜遍历种子${platform === 'facebook' ? '好友、粉丝及关注' : '关注与粉丝'}列表并${platform === 'facebook' ? '添加好友或关注' : '关注'}行业匹配账号`,
    description: `读取 MySQL 中可执行的来源种子，遍历其${platform === 'facebook' ? '好友、粉丝及关注' : '关注与粉丝'}列表，按行业关键词、黑名单及脚本人数规则筛选后，尝试${platform === 'facebook' ? '添加好友或关注' : '关注'}关联账号；分别保存种子处理和每个目标的提交状态。历史保护、已确认和待核对项不会自动重做，脚本没有整批数量上限。`,
    sourceScript: config.expand, batchLimit: null,
    inputs: [`MySQL 中由 ${config.list} 首次导入或后续采集合并的种子名单及历史保护状态。`, 'utils/nameFilter.js 与平台黑名单中的固定筛选规则。'],
    outputs: ['MySQL 中的来源种子处理结果，以及符合筛选并进入尝试的关联目标、提交凭据或失败原因。', '平台黑名单保存到数据库；在“进度与名单”查看具体记录，运行日志仅保留脱敏摘要。'],
    steps: [filters, `按${identity}打开种子主页并遍历关联列表。`, `对符合条件的关联账号先保存操作意图，再尝试${platform === 'facebook' ? '添加好友或关注' : '关注'}；逐条保存确认或待核对结果，种子结束单独记为已处理。`],
    effects: [`会在已登录的平台账号下执行${platform === 'facebook' ? '添加好友或关注' : '关注'}。`, '会更新 MySQL 中的名单、黑名单和操作流水；原始 JS / JSON 文件只作为历史来源，不覆盖。'],
    limitations: [...COMMON.limitations, '没有整批数量上限，会遍历全部符合条件的种子；页面未提供虚构的可调数量。', '种子已处理不等于目标已关注；仅保存进入尝试的目标，不能保证采集了完整的关系网络。', '名称关键词与人数阈值不能证明账号是有效客户，旧 hasUsed 标记不能证明关注成功。'],
  }, {
    ...COMMON, id: `robot.${platform}.chat`, platform, readOnly: false,
    name: `${config.label}｜向尚未联系且未标记失效的名单账号提交首轮产品介绍私信`,
    description: `读取 MySQL 中可执行且通过脚本筛选的账号，填入当前首轮私信模板，保存内容快照后尝试提交；单次最多确认 ${config.cap} 条。旧私信标记、已确认和结果待核对的项受保护，状态和消息内容可在“进度与名单”查看。`,
    sourceScript: `${path.posix.dirname(config.expand)}/chat.js`, batchLimit: config.cap,
    inputs: [`MySQL 中由 ${config.list} 导入的有名称、未标记 hasChated、未标记 notFoundName 的条目${platform === 'tiktok' ? '，并排除 sendFailTip 条目' : ''}。`, 'utils/chatMessage.js 中的固定首轮私信模板与脚本黑名单。'],
    outputs: ['MySQL 中的逐条尝试、当次收件账号与正文快照、平台确认凭据或失败 / 待核对原因。', '当前模板与历史实际内容分别展示；旧名单无正文或时间的记录保持未知，日志不输出客户明细。'],
    steps: ['读取名单并排除脚本已有处理、异常及黑名单条件。', '进入主页或既有会话，检查页面历史消息后尝试提交固定开发消息。', `达到脚本固定上限 ${config.cap} 条后结束；只有明确提交成功才更新处理标记。`],
    effects: ['会向真实平台账号提交私信。', '会更新 MySQL 中的私信状态和追加历史记录，不覆盖原始名单文件。'],
    limitations: [...COMMON.limitations, '历史 hasChated 可能来自旧版本脚本，不能据此判定消息实际已发送或已读。', '页面历史关键词检查不等同于完整的去重、退订或停止跟进机制。'],
  });
}

for (const [index, round, cap] of [[1, 'first', 20], [2, 'second', 50], [3, 'third', 20]]) {
  const flag = index === 1 ? 'hasUsed' : `hasUsed${index}`;
  TASKS.push({
    ...COMMON, id: `robot.email.${round}`, platform: 'email', readOnly: false,
    name: index === 1 ? 'Gmail｜为未处理客户编写公司专属开发信、附加产品目录并预约首轮发送'
      : index === 2 ? 'Gmail｜查找既有开发信会话并预约第二轮跟进内容'
        : 'Gmail｜向未处理第三轮客户新建产品推广邮件、附加目录并预约发送',
    description: `按 MySQL 名单顺序选择本轮可执行且未标记 ${flag} 的联系人，${index === 2 ? '用邮箱和固定主题查找已有开发信会话，填写第二轮跟进内容，未找到会话时跳过' : index === 1 ? '新建包含公司名主题和首轮介绍正文的开发信，并通过现有云盘界面附加产品目录' : '重新新建第三轮产品推广邮件，填写固定主题与正文，并通过现有云盘界面附加目录'}。按国家时间和下个工作日预约，只有观察到预约确认才更新本轮标记；每批最多确认预约 ${cap} 封，跳过项不计入。预约完成不等于邮件送达。`,
    sourceScript: `email/emailApp${index === 1 ? '' : index}.js`, batchLimit: cap,
    inputs: [`MySQL 中由 email/emailLists.js 导入、未标记 ${flag} 且不受已确认或待核对保护的条目；脚本不会强制要求上一轮标记。`, 'utils/chatMessage.js 的本轮模板及 email/timeConfig.js 的国家预约时间配置。'],
    outputs: [`MySQL 中本轮的预约状态及 ${flag} 兼容标记，邮箱按规范化身份去重。`, '当次收件人、标题、正文、可核实的附件名称及预约日期时间快照；观察到 Gmail 预约确认后记为已确认，结果不明保留待核对。'],
    steps: [`按名单顺序选择未标记 ${flag} 的条目。`, index === 2 ? '在 Gmail 查找既有开发信，进入会话编辑跟进内容；具体回复或转发行为需核对当前界面。' : '在 Gmail 填写收件人及固定模板内容。', '根据国家时间配置选择预约时间，未知国家使用默认时间，预约日期避开周末。', `提交前保存正文和预约意图；观察到新预约确认后更新 MySQL 本轮状态，达到 ${cap} 封确认预约上限结束。`],
    effects: ['会在当前 Gmail 登录账号中提交真实邮件预约；到预约时间可能由 Gmail 发送。', '会更新 MySQL 中的本轮状态与操作历史，不覆盖原始邮件名单。'],
    limitations: [...COMMON.limitations, '首轮、二轮、三轮独立筛选自己的历史标记，不自动验证前序触达、回复、退订或送达。', '预约时间沿用脚本国家配置，未实现收件人时区或 Gmail API 回执。', '历史 hasUsed、hasUsed2、hasUsed3 仅是处理标记，不能算作投递或有效客户数。'],
  });
}

TASKS.push({
  ...COMMON, id: 'robot.tools.android', platform: 'tiktok', readOnly: false,
  name: 'Android TikTok｜连接已有 Appium 执行名单关注',
  description: '读取 MySQL 中独立的 TikTok Android 来源种子，连接已就绪的 Appium 与设备，筛选关联账号并尝试关注；种子处理、每个目标和黑名单状态分别保存，任务结束时释放本次设备会话。',
  sourceScript: 'tt/index.js', batchLimit: null,
  inputs: ['特定 Android 设备、Appium 服务，以及 MySQL 中由 tt/FollowingListAlls.js 导入的移动端名单与黑名单。'],
  outputs: ['MySQL 中的移动端种子、关联目标尝试与黑名单状态；“进度与名单”独立展示 Android 场景，运行日志仅记录摘要。'],
  steps: ['连接已启动的 Appium 和配置的 Android 设备。', '按原名单和筛选规则遍历 TikTok 页面并尝试关注。', '分别保存种子处理和目标提交结果；结果不明保留待核对，释放本次设备会话。'],
  effects: ['会操作已登录 TikTok 的 Android 账号并尝试关注，更新 MySQL 名单与历史，原文件保留。'],
  prerequisites: ['当前环境 ImportGenius MySQL 配置可用，移动端名单已导入 robot_ 表。', '已准备 Java、Android SDK、Appium 与 Android 设备，设备中已登录 TikTok。', '默认 Appium 地址为 127.0.0.1:4723/wd/hub；可通过 MY_ROBOT_* 配置覆盖设备参数。'],
  limitations: ['设备版本、TikTok 页面与旧选择器必须兼容；流程结束不能证明全部关注成功。'],
}, {
  ...COMMON, id: 'robot.android.appium', platform: 'tools', readOnly: false,
  name: 'Appium｜启动本项目的移动端服务',
  description: '启动已安装的本地 Appium，等待服务就绪后持续运行；不执行 TikTok 名单操作。终止时仅清理本任务创建的服务。',
  sourceScript: 'android/appium.js', batchLimit: null,
  inputs: ['本项目安装的 Appium 与 MY_ROBOT_APPIUM_* 配置。'], outputs: ['就绪的 Appium 服务与任务日志。'],
  steps: ['检查指定端口与本地 Appium。', '启动服务并等待状态接口就绪。', '等待终止请求并清理自己创建的进程。'],
  effects: ['会启动常驻本地服务，占用本项目任务运行位置。'],
  prerequisites: ['已安装本项目依赖、Java 和 Android SDK。'],
  limitations: ['单独服务运行时页面其他任务需等待；一键执行移动端任务请使用“准备 Appium 并执行 Android TikTok”。'],
}, {
  ...COMMON, id: 'robot.android.full', platform: 'tiktok', readOnly: false,
  name: 'Android TikTok｜准备 Appium 并执行名单关注',
  description: '检查或启动 Appium，等待服务就绪后执行移动端 TikTok 名单任务；结束或终止后释放设备会话和自己启动的服务，已有服务保留。',
  sourceScript: 'android/run.js', batchLimit: null,
  inputs: ['MySQL 中的 TikTok Android 主名单与移动端黑名单，以及 MY_ROBOT_* 设备配置。'],
  outputs: ['数据库中的移动端种子处理与目标尝试、黑名单及脱敏运行日志；Web 与 Android 独立统计。'],
  steps: ['复用已就绪的 Appium，或启动本项目服务。', '等待就绪后执行 Android TikTok 名单关注。', '清理本次设备会话及自己创建的 Appium。'],
  effects: ['可能启动本地 Appium，会操作设备中已登录 TikTok 账号并更新 MySQL 名单和操作历史。'],
  prerequisites: ['当前环境 ImportGenius MySQL 配置可用，移动端名单已导入 robot_ 表。', '已准备 Java、Android SDK 和已登录 TikTok 的 Android 设备。'],
  limitations: ['沿用历史 TikTok 移动端页面选择器，真实设备操作需要人工核验。'],
}, {
  ...COMMON, id: 'robot.tools.list-reset', platform: 'tools', readOnly: false, supported: false,
  name: '名单清理与状态重置工具（未开放）',
  description: '控制台不提供批量清空历史状态。名单合并和规范化工具通过 CLI 默认预览；需要继续或重试时，在“进度与名单”核对具体条目并预览执行范围。',
  sourceScript: 'ig/resetAllfollow.js', batchLimit: null,
  inputs: ['MySQL 当前名单、历史保护与逐条尝试记录。'],
  outputs: ['当前控制台不改写或重置任何名单。'],
  steps: ['仅展示现有工具的接入缺口，需要先定义预览、备份和明确的变更范围。'],
  effects: ['原始工具可能覆盖名单字段或历史状态；此入口已禁用。'],
  prerequisites: ['需为每个工具设计独立的可审查变更及恢复方案。'],
  limitations: ['历史处理标记重置可能引发再次关注、私信或预约邮件。'],
  disabledReason: '历史处理状态受保护，不开放批量重置；请在“进度与名单”按条目核对并预览重试。',
});

for (const [name, tool] of Object.entries(TOOLS)) {
  TASKS.push({
    ...COMMON, id: tool.taskId, platform: 'tools', readOnly: false, legacyTool: true,
    cliOnly: name !== 'website-check', toolName: name, supportsWrite: tool.supportsWrite,
    actionLabel: name === 'website-check' ? '访问官网' : '历史工具',
    name: tool.description, sourceScript: tool.script, batchLimit: null,
    description: name === 'website-check' ? '访问 autoSearch/excel.js 中的客户官网，检查 HTTP 连接结果；将检查统计保存到本地报告，并记录运行日志。仅检查可访问性，不提取联系人或判断采购意向。' : `${tool.description}。命令行通过 robot tool ${name} 执行，结果保存到 my-robot/reports/。`,
    inputs: [`固定工具入口 my-robot/${tool.script} 及其配置、名单。`],
    outputs: ['本地私有 JSON 报告与受控任务日志。'],
    steps: ['读取固定工具入口。', '名单整理从 MySQL 读取并默认预览，显式 --write 才合并到已注册的数据库名单；不会覆盖旧 JS 数组。', '保存工具返回结果并记录流程状态。'],
    effects: [name === 'website-check' ? '访问已配置的客户官网，写入本地检查统计报告。' : '可能访问配置的平台或操作浏览器；具体动作见 my-robot/LEGACY-TOOLS.md。'],
    prerequisites: ['已在项目根目录安装依赖，并准备该工具所需的浏览器、设备或可选凭据。'],
    limitations: ['历史实验功能按现有能力迁移，部分仅预览；报告不代表消息送达或客户有效性。'],
  });
}

TASKS.push({
  ...COMMON, id: 'robot.python.setup', platform: 'tools', readOnly: false, cliOnly: true,
  name: '准备本项目 Python Selenium 依赖', sourceScript: 'python/setup.js', batchLimit: null,
  description: '在本项目 .venv 中创建或修复 Python 环境，按冻结锁安装 Selenium 依赖并检查。',
  inputs: ['本机 Python >=3.10 与 requirements.lock.txt。'], outputs: ['隔离的 .venv、Python 依赖锁与任务日志。'],
  steps: ['检查本项目虚拟环境。', '按锁安装并检查依赖。'], effects: ['下载并安装 Python 包到本项目，不修改系统 Python。'],
  prerequisites: ['本机可执行 Python >=3.10，能够访问 Python 包源。'], limitations: ['安装依赖不会启动浏览器，也不证明浏览器兼容。'],
});

TASKS.push({
  ...COMMON, id: 'robot.database.init', group: '数据库', platform: 'tools', readOnly: false,
  name: '初始化客户开发进度库并导入旧名单', sourceScript: 'progress/initialize.js', batchLimit: null,
  description: '沿用当前环境的 ImportGenius MySQL 配置，创建缺失的 robot_ 表并按文件哈希导入固定名单；保留历史标记和原始来源，不发送消息或执行关注。',
  inputs: ['当前环境已有 MySQL 配置及项目内固定名单。'], outputs: ['客户开发数据表、来源快照和历史保护状态。'],
  steps: ['创建缺失表。', '幂等导入固定名单，保守合并重复身份和历史标记。'],
  effects: ['新增客户开发数据表和导入记录；不覆盖原始文件和已有业务表。'],
  prerequisites: ['当前 TASK_ENV 的 ImportGenius MySQL 配置可用，账号可创建 robot_ 表。'],
  limitations: ['旧标记没有发送时间或正文证据，导入不会补造历史结果。'],
}, {
  ...COMMON, id: 'robot.database.export', platform: 'tools', cliOnly: true, readOnly: false,
  legacyTool: true, toolName: 'list-export', supportsWrite: false,
  name: '导出客户名单、进度与操作历史快照', sourceScript: 'progress/export.js', batchLimit: null,
  description: '从 MySQL 同一只读一致性事务导出联系人与关联目标、来源、场景状态、运行范围、尝试和事件，并保留兼容名单结构；保存私有 JSON 报告到 reports，不覆盖原始文件。',
  inputs: ['当前环境的客户开发数据库。'], outputs: ['包含兼容 lists 与 version: 1 业务表 snapshot 的私有 JSON 报告。'],
  steps: ['在同一只读一致性事务中读取名单、来源、状态、运行、尝试和事件。', '保存私有报告并在任务日志记录路径。'], effects: ['创建本机私有导出文件，不覆盖原始名单，不执行平台动作。'],
  prerequisites: ['数据库可连接。'], limitations: ['业务 JSON 快照不包含 MySQL 用户权限和其他模块数据；任务日志需单独保留。', '不应直接用旧脚本重放已确认或结果待核对的动作。'],
});

const DEFINITIONS = new Map(TASKS.map(task => [task.id, task]));

function resolveRobotRoot() {
  return DEFAULT_ROOT;
}

function getRobotIntegration() {
  const root = resolveRobotRoot();
  try {
    if (!fs.statSync(root).isDirectory()) throw new Error('not-directory');
    return { available: true, root, source: 'bundled', error: '' };
  } catch (_) {
    return { available: false, root, source: 'bundled', error: '项目内 my-robot 目录缺失或不可读取，请完整部署 import-data。' };
  }
}

function fixedFile(root, relative) {
  const resolvedRoot = fs.realpathSync(root);
  const target = fs.realpathSync(path.join(resolvedRoot, relative));
  if (!target.startsWith(`${resolvedRoot}${path.sep}`) || !fs.statSync(target).isFile()) throw new Error('invalid-file');
  return target;
}

function getRobotTask(taskId) {
  return DEFINITIONS.get(taskId);
}

function taskAvailability(task, integration = getRobotIntegration()) {
  if (!task.supported) return { available: false, disabledReason: task.disabledReason || '此能力尚未适配。' };
  if (!integration.available) return { available: false, disabledReason: integration.error };
  if (task.readOnly) return { available: true, disabledReason: '' };
  try {
    const source = fs.readFileSync(fixedFile(integration.root, task.sourceScript), 'utf8');
    if (!/module\.exports\s*=\s*\{[^}]*\bstartApp\b[^}]*\}/.test(source) || !/require\.main\s*===\s*module/.test(source)) {
      return { available: false, disabledReason: '脚本尚未提供可等待的 startApp 导出及受保护的命令行入口。' };
    }
    return { available: true, disabledReason: '' };
  } catch (_) {
    return { available: false, disabledReason: `固定入口 ${task.sourceScript} 缺失、不可读取或超出根目录。` };
  }
}

function getRobotCatalog() {
  const robot = getRobotIntegration();
  robot.readTokenRequired = require('../../config/environment').getRobotReadTokenRequired();
  return { robot, tasks: TASKS.filter(task => !task.cliOnly).map(task => ({ ...task, ...taskAvailability(task, robot) })) };
}

function getRobotTasks() { return TASKS.slice(); }

function validateRobotParams(taskId, value = {}) {
  const task = getRobotTask(taskId);
  if (!task) throw Object.assign(new Error('未知客户开发任务。'), { status: 404 });
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw Object.assign(new Error('任务参数格式错误。'), { status: 400 });
  const keys = Object.keys(value);
  if (task.readOnly) {
    if (keys.length) throw Object.assign(new Error('只读名单检查仅接受空参数对象。'), { status: 400 });
    return {};
  }
  if (task.legacyTool) {
    if (keys.some(key => !['acknowledged', 'write'].includes(key)) || value.acknowledged !== true ||
        (value.write !== undefined && typeof value.write !== 'boolean') || (value.write === true && !task.supportsWrite)) {
      throw Object.assign(new Error('工具参数仅允许 acknowledged: true 与该工具支持的布尔 write。'), { status: 400 });
    }
    return { acknowledged: true, write: value.write === true };
  }
  if (keys.some(key => !['acknowledged', 'previewId'].includes(key)) || value.acknowledged !== true ||
      (value.previewId !== undefined && (typeof value.previewId !== 'string' || !/^[0-9a-f-]{36}$/.test(value.previewId)))) {
    throw Object.assign(new Error('外部动作必须且只能提交 acknowledged: true，确认关注、私信或邮件预约及数据库名单状态变更。'), { status: 400 });
  }
  return { acknowledged: true, ...(value.previewId ? { previewId: value.previewId } : {}) };
}

function assertRobotTaskAvailable(taskId) {
  const task = getRobotTask(taskId);
  if (!task) throw Object.assign(new Error('未知客户开发任务。'), { status: 404 });
  const integration = getRobotIntegration();
  const availability = taskAvailability(task, integration);
  if (!availability.available) throw Object.assign(new Error(availability.disabledReason), { status: 503 });
  return { task, root: integration.root };
}

module.exports = { getRobotCatalog, getRobotTasks, getRobotIntegration, getRobotTask, validateRobotParams, assertRobotTaskAvailable, fixedFile };
