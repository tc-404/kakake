/**
 * Android 打包输出美化。
 *
 * 背景：Gradle 默认富控制台会往终端糊 <====> 72% EXECUTING / IDLE 这类
 * 无信息量的刷新行，任务名又是 :compileReleaseKotlin 这种内部命名。
 * 这里把这些流解析成结构化事件，交给 android-build.mjs 渲染成中文进度。
 *
 * 纯函数模块：不碰 stdout，便于测试。安全原则——只分类、不吞信息：
 *  - 错误/异常仍归为 error / passthrough，原文完整保留；
 *  - 编译器的 deprecation / Gradle 废弃特性提示归为 warning，原文保留，
 *    由调用方在结尾以「提示（非致命）」汇总展示，避免混在正常输出里
 *    被误认为打包出错；
 *  - 只丢弃纯刷新类噪音（IDLE、进度条重绘、空行）。
 */

// Gradle 任务 → 中文说明。只映射常见的，未知任务保留原名。
const TASK_LABELS = new Map([
  [':configureCMakeRelWithDebInfo[arm64-v8a]', '配置原生编译'],
  [':configureCMakeRelWithDebInfo', '配置原生编译'],
  [':buildCMakeRelWithDebInfo[arm64-v8a]', '编译原生库 libnode'],
  [':buildCMakeRelWithDebInfo', '编译原生库 libnode'],
  [':compileReleaseKotlin', '编译 Kotlin 代码'],
  [':compileReleaseJavaWithJavac', '编译 Java 代码'],
  [':compileReleaseShaders', '编译着色器'],
  [':mergeReleaseAssets', '合并资源文件'],
  [':compressReleaseAssets', '压缩资源文件'],
  [':processReleaseResources', '处理应用资源'],
  [':mergeReleaseResources', '合并应用资源'],
  [':packageReleaseResources', '打包资源表'],
  [':generateReleaseResources', '生成资源索引'],
  [':lintVitalAnalyzeRelease', '代码静态检查'],
  [':lintVitalReportRelease', '生成检查报告'],
  [':lintVitalRelease', '代码静态检查'],
  [':dexBuilderRelease', '转换字节码'],
  [':mergeDexRelease', '合并字节码'],
  [':mergeExtDexRelease', '合并依赖字节码'],
  [':packageRelease', '生成 APK 安装包'],
  [':stripReleaseDebugSymbols', '裁剪调试符号'],
  [':extractReleaseNativeSymbolTables', '提取原生符号表'],
  [':mergeReleaseNativeLibs', '合并原生库'],
  [':mergeReleaseJniLibFolders', '收集原生库目录'],
  [':mergeReleaseNativeDebugMetadata', '合并原生调试信息'],
  [':desugarReleaseFileDependencies', '转换依赖语法'],
  [':validateSigningRelease', '校验签名配置'],
  [':writeReleaseSigningConfigVersions', '写入签名版本'],
  [':optimizeReleaseResources', '优化资源'],
  [':mergeReleaseArtProfile', '合并性能配置'],
  [':compileReleaseArtProfile', '编译性能配置'],
  [':processReleaseMainManifest', '处理应用清单'],
  [':processReleaseManifest', '生成应用清单'],
  [':processReleaseManifestForPackage', '打包应用清单'],
  [':checkReleaseDuplicateClasses', '检查重复类'],
  [':checkReleaseAarMetadata', '检查依赖元数据'],
  [':checkKotlinGradlePluginConfigurationErrors', '检查 Kotlin 插件配置'],
  [':mapReleaseSourceSetPaths', '映射源码路径'],
  [':createReleaseCompatibleScreenManifests', '生成屏幕适配清单'],
  [':extractDeepLinksRelease', '提取深链配置'],
  [':parseReleaseLocalResources', '解析本地资源'],
  [':generateReleaseResValues', '生成资源常量'],
  [':javaPreCompileRelease', '准备 Java 编译'],
  [':collectReleaseDependencies', '收集依赖信息'],
  [':sdkReleaseDependencyData', '记录 SDK 依赖'],
  [':extractReleaseVersionControlInfo', '提取版本信息'],
  [':extractProguardFiles', '提取混淆配置'],
  [':generateReleaseAssets', '生成发布资源'],
  [':writeReleaseAppMetadata', '写入应用元数据'],
  [':extractReleaseNativeSymbolTables', '提取原生符号表'],
  [':processReleaseJavaRes', '处理 Java 资源'],
  [':mergeReleaseJavaResource', '合并 Java 资源'],
  [':mergeReleaseGlobalSynthetics', '合成辅助类'],
  [':generateReleaseLintVitalReportModel', '准备检查数据'],
  [':createReleaseApkListingFileRedirect', '生成 APK 索引'],
  [':assembleRelease', '构建收尾'],
  [':buildKotlinToolingMetadata', '准备 Kotlin 工具链'],
  [':preBuild', '构建准备'],
  [':preReleaseBuild', '发布构建准备'],
]);

export function describeTask(name) {
  return TASK_LABELS.get(name) || name;
}

/** 渲染进度条。done 超过 total 时截断，total 为 0 时显示全空。 */
export function renderProgressBar(done, total, { width = 10 } = {}) {
  const filled = total > 0 ? Math.min(width, Math.max(0, Math.round((done / total) * width))) : 0;
  return '█'.repeat(filled) + '░'.repeat(width - filled);
}

export function formatDuration(ms) {
  if (ms < 1000) return `${(Math.max(0, ms) / 1000).toFixed(1)} 秒`;
  const totalSec = Math.round(ms / 1000);
  const min = Math.floor(totalSec / 60);
  const sec = totalSec % 60;
  if (min === 0) return `${sec} 秒`;
  return `${min} 分 ${sec} 秒`;
}

/** mm:ss 计时显示，给「当前步骤已经跑了多久」用 */
export function formatClock(ms) {
  const totalSec = Math.max(0, Math.floor(ms / 1000));
  const min = Math.floor(totalSec / 60);
  const sec = totalSec % 60;
  return `${String(min).padStart(2, '0')}:${String(sec).padStart(2, '0')}`;
}

/**
 * 把 Gradle/Kotlin 输出里的 file:/// 绝对路径压缩成相对路径或文件名，
 * 便于在「提示」区一行显示。只改路径，不改告警正文。
 */
export function shortenGradleText(raw) {
  return String(raw).replace(/file:\/\/\/[^\s)]+/g, (uri) => {
    let p = uri.slice('file:///'.length);
    try { p = decodeURIComponent(p); } catch { /* 保留原样 */ }
    const norm = p.replace(/\\/g, '/');
    const at = norm.indexOf('/src/Android/');
    if (at >= 0) return norm.slice(at + '/src/Android/'.length);
    const segs = norm.split('/');
    return segs.length > 2 ? `${segs[segs.length - 2]}/${segs[segs.length - 1]}` : norm;
  });
}

const TASK_RE = /^>\s*Task\s+(:\S+?)(?:\s+(UP-TO-DATE|SKIPPED|NO-SOURCE|FAILED))?\s*$/;
const SUCCESS_RE = /^BUILD SUCCESSFUL(?:\s+in\s+(.+?))?\s*$/;
const FAILURE_RE = /^BUILD FAILED(?:\s+in\s+(.+?))?\s*$/;
// 明确无误的噪音：富控制台刷新条、纯 IDLE、空行、无 "Task " 的任务缩写行
const NOISE_RE = /^(IDLE|<[=\- ]+>\s*\d+%\s*.*|>\s*:\S+)$/;
// Gradle 自身每次构建都会打的固定说明（--no-daemon 提示、废弃特性文档链接、
// 任务统计行等），与本次代码无关，归入噪音不展示，避免被当成报错
const GRADLE_BOILERPLATE_RE = /^(?:To honour the JVM settings for this build|Daemon will be stopped at the end of the build|\[Incubating\] Problems report is available at:|For more (?:information|on this), please refer to https?:\/\/docs\.gradle\.org\/|See https?:\/\/docs\.gradle\.org\/\d[^\s]*\/userguide\/|You can use '--warning-mode all'|\d+ actionable tasks: \d+ (?:executed|up-to-date|skipped)$)/;

// Kotlin（w:）、javac（warning:）、Gradle 自身（Deprecated Gradle features…）的非致命提示
const WARNING_RE = /^(?:w:|warning:|Warning:|WARNING:|Note:|Deprecated Gradle features were used in this build)/;
// 真正需要关注并立即原样展示的错误行
const ERROR_RE = /^(?:e:|error:|Error:|FAILURE:|Execution failed for task|Caused by:|\* What went wrong|A failure occurred while executing)/;

/**
 * 单行分类：
 *  - 'noise'       纯刷新噪音
 *  - 'task'        Gradle 任务进度
 *  - 'result'      BUILD SUCCESSFUL / FAILED
 *  - 'warning'     非致命提示（原文保留，由调用方汇总）
 *  - 'error'       明确错误（原文保留，立即展示）
 *  - 'passthrough' 其它所有输出（原文保留）
 */
export function classifyGradleLine(line) {
  const text = String(line).replace(/\r$/, '');
  if (text.trim() === '' || NOISE_RE.test(text) || GRADLE_BOILERPLATE_RE.test(text)) return 'noise';
  if (TASK_RE.test(text)) return 'task';
  if (SUCCESS_RE.test(text) || FAILURE_RE.test(text)) return 'result';
  if (WARNING_RE.test(text)) return 'warning';
  if (ERROR_RE.test(text)) return 'error';
  return 'passthrough';
}

export class GradleStreamParser {
  constructor() {
    this.taskCount = 0;
  }

  feed(line) {
    const text = String(line).replace(/\r$/, '');
    const kind = classifyGradleLine(text);

    if (kind === 'noise') return { type: 'noise' };

    if (kind === 'task') {
      const task = text.match(TASK_RE);
      this.taskCount++;
      const name = task[1];
      return {
        type: 'task',
        task: name,
        label: describeTask(name),
        status: task[2] || 'running',
        count: this.taskCount,
      };
    }

    if (kind === 'result') {
      const ok = text.match(SUCCESS_RE);
      if (ok) return { type: 'result', success: true, detail: ok[1] || '' };
      const bad = text.match(FAILURE_RE);
      return { type: 'result', success: false, detail: bad ? (bad[1] || '') : '' };
    }

    if (kind === 'warning') return { type: 'warning', raw: text };
    if (kind === 'error') return { type: 'error', raw: text };

    // 其余一律透传：未知提示、异常堆栈、Gradle 说明行都不能吞。
    return { type: 'passthrough', raw: text };
  }
}
