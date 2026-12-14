/**
 * tests/verify-bundle.mjs
 * 纯净写作协作模式插件（chuanban-dsh-writingset）全链路自检验证套件
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT_DIR = path.resolve(__dirname, '..');

console.log('='.repeat(70));
console.log('开始执行 chuanban-dsh-writingset 插件自检测试套件...');
console.log('='.repeat(70));

// ============================================================================
// 测试 1：校验核心文件存在性与导出入口
// ============================================================================
console.log('\n[Test 1] 校验核心工程文件与导出入口...');

const requiredFiles = [
  'package.json',
  'cordis.patch.yml',
  'src/presets.ts',
  'src/index.ts',
  'src/client/panel.js',
  'dist/presets.js',
  'dist/index.js',
  'dist/client.js',
  'scripts/switch-preset.mjs',
];

for (const relPath of requiredFiles) {
  const absPath = path.join(ROOT_DIR, relPath);
  assert.ok(fs.existsSync(absPath), `缺少必要文件: ${relPath}`);
}

// 检查 package.json 结构
const pkg = JSON.parse(fs.readFileSync(path.join(ROOT_DIR, 'package.json'), 'utf-8'));
assert.equal(pkg.name, 'chuanban-dsh-writingset', 'package.json name 必须为 chuanban-dsh-writingset');
assert.match(pkg.version, /^\d+\.\d+\.\d+$/, 'package.json version 必须为合法 semver');
assert.equal(pkg.type, 'module');
assert.ok(pkg.exports['.'], 'package.json 缺少 . 导出');
assert.ok(pkg.exports['./presets'], 'package.json 缺少 ./presets 导出');
assert.ok(pkg.exports['./client'], 'package.json 缺少 ./client 导出');
assert.equal(pkg.dsh?.bundle?.patch, './cordis.patch.yml', 'dsh.bundle.patch 指向必须为 ./cordis.patch.yml');

// 动态导入 dist 模块
const presetsModule = await import('../dist/presets.js');
const hostModule = await import('../dist/index.js');

assert.ok(presetsModule.BASE_TOOL_PROTOCOL, 'presets.js 必须导出 BASE_TOOL_PROTOCOL');
assert.ok(presetsModule.WRITING_PRESET_BRICKS, 'presets.js 必须导出 WRITING_PRESET_BRICKS');
assert.equal(typeof presetsModule.assembleWritingPrompt, 'function', 'presets.js 必须导出 assembleWritingPrompt 函数');

assert.equal(hostModule.name, 'writing-brick-injector', 'hostModule.name 必须为 writing-brick-injector');
assert.deepEqual(hostModule.inject, ['systemPrompt'], 'hostModule.inject 必须包含 systemPrompt');
assert.equal(typeof hostModule.apply, 'function', 'hostModule.apply 必须为函数');

// 客户端为 DSH lazy-CJS 格式（window.__ModuleLoader__.load），在 vm 沙箱中加载并校验槽位注册
const clientSource = fs.readFileSync(path.join(ROOT_DIR, 'dist/client.js'), 'utf-8');
assert.ok(clientSource.includes('window.__ModuleLoader__.load('), 'client.js 必须使用 window.__ModuleLoader__.load');
let loaded;
const sandbox = {
  window: { __ModuleLoader__: { load: (m) => { loaded = m; } } },
  Symbol,
  Object,
};
sandbox.globalThis = sandbox;
(await import('node:vm')).runInNewContext(clientSource, sandbox);
assert.equal(loaded.id, 'chuanban-dsh-writingset', 'client 模块 id 必须为 chuanban-dsh-writingset');
const fakeReact = { createElement: (...a) => a, useState: (v) => [v, () => {}] };
const clientExports = loaded.factory((id) => {
  if (id === 'react') return fakeReact;
  throw new Error('unexpected require: ' + id);
});
assert.equal(typeof clientExports.apply, 'function', 'client.apply 必须为函数');
assert.ok(clientExports.inject.includes('configForms') && clientExports.inject.includes('slots'), 'client.inject 缺少必需服务');
assert.equal(clientExports.PRESET_OPTIONS.length, 5, 'client 必须暴露 5 个预设选项');

const registered = [];
const effects = [];
const mockClientCtx = {
  configForms: {
    get: () => ({ set: () => Promise.resolve(true) }),
    whileServed: (nss, register) => { assert.equal(JSON.stringify(nss), '["writing-brick-injector"]'); return register(new Set(nss)); },
  },
  slots: {
    inject: (name, fn) => fn(),
    register: (opts) => { registered.push(opts); return () => {}; },
  },
  effect: (fn) => effects.push(fn()),
};
clientExports.apply(mockClientCtx);
const sectionEntry = registered.find((o) => o.name === 'settings.section');
assert.ok(sectionEntry, '必须向 settings.section 注册');
assert.equal(sectionEntry.id, 'writing-preset');
assert.equal(sectionEntry.order, 25);
assert.equal(sectionEntry.label(), '写作协作配置');
assert.ok(registered.find((o) => o.name === 'plugins.item'), '必须向 plugins.item 注册');


console.log('✓ [Test 1 通过] 所有关键文件与 ESM 模块导出接口验证完毕。');

// ============================================================================
// 测试 2：模拟 DSH SystemPrompt 变量插值与五大预设组合测试
// ============================================================================
console.log('\n[Test 2] 模拟 DSH SystemPrompt 模板变量插值与五大预设验证...');

class MockSystemPromptService {
  constructor() {
    this.variables = new Map();
  }

  variable(name, getter) {
    assert.ok(/^[a-z][a-z0-9_]*$/.test(name), `变量名 ${name} 不符合 DSH 小写下划线命名规范`);
    this.variables.set(name, getter);
  }

  // 模拟 DSH 的严格模板插值逻辑
  render(template, context) {
    return template.replace(/\{\{([a-z][a-z0-9_]*)\}\}/g, (_, varName) => {
      const getter = this.variables.get(varName);
      if (!getter) return '';
      const val = getter(context);
      return typeof val === 'string' ? val : '';
    });
  }
}

// 模拟 Cordis Context
// 宿主 dsh-tools/json-schema.ts 的强制子集（assertSupportedJsonSchema）复刻：
// 仅允许 type/oneOf/properties/required/additionalProperties/items/enum/const + 注解关键字；
// required 只允许出现在 type:object 节点上且必须为字符串数组并逐一存在于 properties。
const SUBSET_CONSTRAINT = new Set(['type', 'oneOf', 'properties', 'required', 'additionalProperties', 'items', 'enum', 'const']);
const SUBSET_ANNOTATION = new Set(['description', 'title', 'default', 'examples']);
const SUBSET_TYPES = ['object', 'array', 'string', 'number', 'integer', 'boolean', 'null'];
function assertSchemaSubset(node, path, violations) {
  if (typeof node !== 'object' || node === null || Array.isArray(node)) {
    violations.push(`${path} must be a schema object`);
    return;
  }
  for (const key of Object.keys(node)) {
    if (!SUBSET_CONSTRAINT.has(key) && !SUBSET_ANNOTATION.has(key)) violations.push(`${path}.${key} is not a supported keyword`);
  }
  if (typeof node.description === 'boolean') violations.push(`${path}.description must be a string`);
  const hasType = Object.hasOwn(node, 'type');
  const hasOneOf = Object.hasOwn(node, 'oneOf');
  if (hasType && hasOneOf) { violations.push(`${path} cannot declare both type and oneOf`); return; }
  if (!hasType) return;
  const type = node.type;
  if (!SUBSET_TYPES.includes(type)) { violations.push(`${path}.type must be one of ${SUBSET_TYPES.join('/')}`); return; }
  const allowedBeside = {
    properties: ['object'], required: ['object'], additionalProperties: ['object'], items: ['array'],
    enum: ['string', 'number', 'integer', 'boolean', 'null'], const: ['string', 'number', 'integer', 'boolean', 'null'],
  };
  for (const [key, types] of Object.entries(allowedBeside)) {
    if (Object.hasOwn(node, key) && !types.includes(type)) violations.push(`${path}.${key} is not supported on type "${type}"`);
  }
  if (type === 'object' && Object.hasOwn(node, 'properties') && typeof node.properties === 'object' && node.properties !== null) {
    for (const [k, child] of Object.entries(node.properties)) assertSchemaSubset(child, `${path}.properties.${k}`, violations);
    if (Object.hasOwn(node, 'required')) {
      if (!Array.isArray(node.required) || node.required.some((e) => typeof e !== 'string')) {
        violations.push(`${path}.required must be an array of strings`);
      } else {
        for (const key of node.required) {
          if (!Object.hasOwn(node.properties, key)) violations.push(`${path}.required names "${key}" which is not in properties`);
        }
      }
    }
  }
  if (type === 'array' && Object.hasOwn(node, 'items')) assertSchemaSubset(node.items, `${path}.items`, violations);
}

/** 宿主同款工具定义契约校验：DSH tools.register 在新建会话时执行的 TypeError + JSON Schema 子集校验 + render 冒烟。 */
function assertHostToolContract(registered) {
  for (const tool of registered) {
    const o = tool.output;
    assert.ok(o !== undefined && o !== null && typeof o === 'object', `tool "${tool.name}" 必须声明 output 对象（宿主 register 校验）`);
    assert.equal(typeof o.render, 'function', `tool "${tool.name}" output.render 必须为函数`);
    assert.ok(o.presentationMeta === undefined || typeof o.presentationMeta === 'function', `tool "${tool.name}" presentationMeta 必须为函数`);
    assert.ok(o.schema && typeof o.schema === 'object' && o.schema.type === 'object', `tool "${tool.name}" output.schema 必须为 object JSON Schema`);
    const violations = [];
    assertSchemaSubset(o.schema, 'schema', violations);
    assert.deepStrictEqual(violations, [], `tool "${tool.name}" output.schema 必须通过宿主 assertSupportedJsonSchema 子集校验`);
    // parameters 直接上模型 API 的 function schema 线缆：必须是编译后的原始 JSON Schema
    // （顶层 type:'object' + required 数组），而不是 defineTool 入参的属性表方言。
    const p = tool.parameters;
    assert.ok(p && typeof p === 'object' && !Array.isArray(p), `tool "${tool.name}" 必须声明 parameters 对象`);
    assert.equal(p.type, 'object', `tool "${tool.name}" parameters.type 必须为 'object'（模型 API 要求，属性表方言会被拒：Invalid schema ... got 'type: null'）`);
    const pv = [];
    assertSchemaSubset(p, 'parameters', pv);
    assert.deepStrictEqual(pv, [], `tool "${tool.name}" parameters 必须通过 JSON Schema 子集校验`);
    const fake = {};
    for (const [k, spec] of Object.entries(o.schema.properties ?? {})) {
      fake[k] = spec.type === 'integer' || spec.type === 'number' ? 1 : spec.type === 'boolean' ? true : 'x';
    }
    const blocks = o.render({}, fake);
    assert.ok(Array.isArray(blocks) && blocks.length >= 1 && blocks[0].type === 'text' && typeof blocks[0].text === 'string', `tool "${tool.name}" render 必须返回 [{type:'text'}]`);
  }
}

function createMockContext() {
  const events = new Map();
  const sp = new MockSystemPromptService();
  return {
    systemPrompt: sp,
    on(event, handler) {
      if (!events.has(event)) events.set(event, []);
      events.get(event).push(handler);
    },
    emit(event, ...args) {
      const handlers = events.get(event) || [];
      for (const h of handlers) h(...args);
    },
    effect(fn) {
      return fn();
    },
  };
}

// 1. 验证默认配置（pro - v2 无我沉浸版）
{
  const ctx = createMockContext();
  hostModule.apply(ctx, { activePreset: 'pro', includeBaseProtocol: true });
  const rendered = ctx.systemPrompt.render('{{writing_active_brick}}');

  assert.match(rendered, /【当前职能：职业写手】/, 'pro 模式必须包含职业写手标题');
  assert.match(rendered, /以“忘我”为最高职业操守/, 'pro 模式必须是 v2 无我沉浸版');
  assert.match(rendered, /【文档与工具协作准则】/, 'pro 模式必须拼接底座准则');
  assert.match(rendered, /无痕编辑，拒绝汇报/, '底座准则必须包含无痕编辑');
  assert.ok(rendered.includes('`glob`') && rendered.includes('`grep`'), '底座准则应说明 glob/grep 只读查找（fs-search 已挂载）');
}

// 2. 验证 play 预设（纯粹娱乐）
{
  const ctx = createMockContext();
  hostModule.apply(ctx, { activePreset: 'play', includeBaseProtocol: true });
  const rendered = ctx.systemPrompt.render('{{writing_active_brick}}');

  assert.match(rendered, /【当前职能：纯粹娱乐与灵感共谋】/);
  assert.match(rendered, /天马行空时的共谋者/);
  assert.match(rendered, /【文档与工具协作准则】/);
}

// 3. 验证 rp 预设（创作与 RP 扮演）
{
  const ctx = createMockContext();
  hostModule.apply(ctx, { activePreset: 'rp', includeBaseProtocol: true });
  const rendered = ctx.systemPrompt.render('{{writing_active_brick}}');

  assert.match(rendered, /【当前职能：全浸入式叙事与 RP 演绎】/);
  assert.match(rendered, /严守“第四面墙”/);
  assert.match(rendered, /Show, don't tell/);
  assert.match(rendered, /【文档与工具协作准则】/);
}

// 4. 验证 pure 预设（纯净通用写作底座 · 无角色偏见白板）
{
  const ctx = createMockContext();
  hostModule.apply(ctx, { activePreset: 'pure', includeBaseProtocol: true });
  const rendered = ctx.systemPrompt.render('{{writing_active_brick}}');

  assert.ok(!rendered.includes('【当前职能'), 'pure 预设严禁包含任何职能人设');
  assert.match(rendered, /【文档与工具协作准则】/, 'pure 预设必须包含公共底座准则');
}

// 5. 验证 pro-v1 预设（留档备选：第一性原理锋利版）
{
  const ctx = createMockContext();
  hostModule.apply(ctx, { activePreset: 'pro-v1', includeBaseProtocol: true });
  const rendered = ctx.systemPrompt.render('{{writing_active_brick}}');

  assert.match(rendered, /【当前职能：第一性原理职业写手】/);
  assert.match(rendered, /彻底服从创作第一性原理/);
  assert.match(rendered, /【文档与工具协作准则】/);
}

// 6. 验证 Cordis Volatile 响应式对象模拟（.get() 解包）与热更新
{
  const ctx = createMockContext();
  let dynamicPreset = 'pro';
  const volatileConfig = {
    activePreset: {
      get() {
        return dynamicPreset;
      },
    },
    includeBaseProtocol: true,
  };

  hostModule.apply(ctx, volatileConfig);

  // 初始应为 pro
  let rendered = ctx.systemPrompt.render('{{writing_active_brick}}');
  assert.match(rendered, /以“忘我”为最高职业操守/);

  // 动态修改 Volatile 配置并模拟触发 volatile-update
  let promptChangeFired = false;
  ctx.on('system-prompt/change', () => {
    promptChangeFired = true;
  });

  dynamicPreset = 'play';
  ctx.emit('loader/volatile-update');

  assert.ok(promptChangeFired, '监听到 volatile-update 时必须触发 system-prompt/change 事件');
  rendered = ctx.systemPrompt.render('{{writing_active_brick}}');
  assert.match(rendered, /【当前职能：纯粹娱乐与灵感共谋】/, '响应式读取必须自动返回更新后的预设');
}

// 7. 验证 custom 模式（append）与 includeBaseProtocol=false
{
  const customText = '【特别规定】严格遵守三幕剧结构，在第二幕中段设置重大危机。';
  const result = presetsModule.assembleWritingPrompt({
    activePreset: 'pure',
    includeBaseProtocol: false,
    customPromptOverride: customText,
    workspacePromptMode: 'custom',
    customPromptBehavior: 'append',
  });
  assert.equal(result, customText, 'custom(append) 下 pure 且关闭底座时，结果应精准为自定义文本');
}

console.log('✓ [Test 2 通过] SystemPrompt 模板插值、5 种预设切换、Volatile 响应式与自定义覆盖验证通过。');

// ============================================================================
// 测试 3：校验 cordis.patch.yml 声明式补丁合规性
// ============================================================================
console.log('\n[Test 3] 校验 cordis.patch.yml 纯净沙箱与隔离配置...');

const patchYaml = fs.readFileSync(path.join(ROOT_DIR, 'cordis.patch.yml'), 'utf-8');
// 注释行不参与无效配置键扫描（文件头说明会提及这些键名）
const patchYamlEffective = patchYaml
  .split('\n')
  .filter((line) => !line.trim().startsWith('#'))
  .join('\n');

assert.match(patchYaml, /id:\s*agent-preset-registry/, '补丁必须包含 agent-preset-registry 配置');
assert.match(patchYaml, /default:\s*writing/, '默认预设必须设置为 writing');
assert.match(patchYaml, /id:\s*writing-brick-injector/, '必须包含 writing-brick-injector 注入器');
assert.match(patchYaml, /id:\s*preset-writing\b/, '必须包含 preset-writing 主预设');
assert.match(patchYaml, /prefix:\s*['"]\{\{writing_active_brick\}\}['"]/, '主预设必须使用 {{writing_active_brick}} 变量插值');
assert.match(patchYaml, /complete:\s*true/, '预设必须开启 complete: true 以彻底清除原生编程提示词');
assert.match(patchYaml, /includeRuntimeContext:\s*false/, '预设必须开启 includeRuntimeContext: false 以静音沙箱与审批上下文');
assert.match(
  patchYaml,
  /isolate:\s*[\r\n]+\s*fs:\s*true[\r\n]+\s*attachments:\s*true/,
  '文件工具组必须 isolate fs + attachments：剥离沙箱参数，且切断根作用域 attachment-local 使 read_image 不注册',
);
// DSH 0.3.0+ 的 @deepseek-ai/dsh-tool-fs Config 新增 read/readImage/write/edit/applyPatch 开关，
// 其中 applyPatch 默认随 edit 启用并自带删除文件与工程补丁提示词，故必须显式关闭 readImage: false 与 applyPatch: false
// （同时保留上方 isolate fs/attachments 兼容 DSH 0.2.x 并剥离 sandbox_permissions/justification）。
assert.match(patchYamlEffective, /\breadImage:\s*false\b/, '0.3.0+ tool-fs 必须显式设置 readImage: false');
assert.match(patchYamlEffective, /\bapplyPatch:\s*false\b/, '0.3.0+ tool-fs 必须显式设置 applyPatch: false（禁用带删文件能力的 apply_patch）');
assert.doesNotMatch(patchYamlEffective, /\breadImage:\s*true\b/, '不得开启 readImage: true');
assert.doesNotMatch(patchYamlEffective, /\bapplyPatch:\s*true\b/, '不得开启 applyPatch: true');
// 预设已挂载 tool-fs-search（glob/grep 只读查找），协作准则同步引用，且组内声明必须存在
assert.ok(patchYaml.includes("'@deepseek-ai/dsh-tool-fs-search'"), 'pure-fs 组必须挂载 dsh-tool-fs-search（目录列举/内容检索）');
const fsSearchCount = (patchYaml.match(/dsh-tool-fs-search/g) || []).length;
assert.ok(fsSearchCount >= 5, `五个预设的 pure-fs 组均须挂载 fs-search（实际 ${fsSearchCount} 处）`);
assert.match(patchYamlEffective, /`glob`/, '协作准则应说明 glob 查找（fs-search 已挂载）');

// 校验 4 个直选预设行已声明且默认 disabled: true
const directPresets = ['preset-writing-pro', 'preset-writing-play', 'preset-writing-rp', 'preset-writing-pure'];
for (const pId of directPresets) {
  assert.ok(patchYaml.includes(`id: ${pId}`), `cordis.patch.yml 必须包含直选预设行 ${pId}`);
}
const disabledCount = (patchYaml.match(/disabled:\s*true/g) || []).length;
assert.ok(disabledCount >= 4, '4 个直选预设行必须默认标记 disabled: true');

console.log('✓ [Test 3 通过] cordis.patch.yml 声明式架构、净化隔离参数与直选预设行完整合规。');

// ============================================================================
// 测试 4：CLI 切换工具集成测试
// ============================================================================
console.log('\n[Test 4] 测试 scripts/switch-preset.mjs 命令行工具切换与 YAML 同步...');

// 1. 运行 --list 命令
const listOutput = execSync(`node ${path.join(ROOT_DIR, 'scripts/switch-preset.mjs')} --list`, { encoding: 'utf-8' });
assert.match(listOutput, /职业写手（v2 无我沉浸版 · 默认）/);
assert.match(listOutput, /纯粹娱乐/);
assert.match(listOutput, /创作与 RP 扮演/);

// 2. 切换为 play
execSync(`node ${path.join(ROOT_DIR, 'scripts/switch-preset.mjs')} play`, { encoding: 'utf-8' });
const patchAfterPlay = fs.readFileSync(path.join(ROOT_DIR, 'cordis.patch.yml'), 'utf-8');
assert.match(patchAfterPlay, /activePreset:\s*play/, '切换后 cordis.patch.yml 的 activePreset 必须更新为 play');

// 3. 运行 --show 验证预览输出
const showOutput = execSync(`node ${path.join(ROOT_DIR, 'scripts/switch-preset.mjs')} --show`, { encoding: 'utf-8' });
assert.match(showOutput, /【当前职能：纯粹娱乐与灵感共谋】/);

// 4. 切回默认的 pro
execSync(`node ${path.join(ROOT_DIR, 'scripts/switch-preset.mjs')} pro`, { encoding: 'utf-8' });
const patchAfterPro = fs.readFileSync(path.join(ROOT_DIR, 'cordis.patch.yml'), 'utf-8');
assert.match(patchAfterPro, /activePreset:\s*pro/, '切回后 cordis.patch.yml 的 activePreset 必须恢复为 pro');

console.log('✓ [Test 4 通过] CLI 切换工具无损更新 cordis.patch.yml 测试完成。');

// ============================================================================
// 测试 5：工作区提示三模式矩阵（off / custom / workspace）与工作区文档读取
// ============================================================================
console.log('\n[Test 5] 工作区提示三模式矩阵与 readWorkspaceDocs 真实文件系统验证...');

// 5.1 off 模式：customPromptOverride 不生效（保持初始纯净）
{
  const out = presetsModule.assembleWritingPrompt({
    activePreset: 'pro', includeBaseProtocol: true,
    customPromptOverride: '【不应出现的文本】', workspacePromptMode: 'off',
  });
  assert.ok(!out.includes('【不应出现的文本】'), 'off 模式下自定义文本不得混入');
}

// 5.2 custom 模式：append 追加在后 / replace 整段替换
{
  const base = presetsModule.assembleWritingPrompt({ activePreset: 'pro', includeBaseProtocol: true });
  const appended = presetsModule.assembleWritingPrompt({
    activePreset: 'pro', includeBaseProtocol: true,
    customPromptOverride: '【特别规定】三幕剧', workspacePromptMode: 'custom', customPromptBehavior: 'append',
  });
  assert.ok(appended.startsWith(base), 'append 模式初始提示必须在前');
  assert.ok(appended.endsWith('【特别规定】三幕剧'), 'append 模式自定义文本必须追加在后');
  const replaced = presetsModule.assembleWritingPrompt({
    activePreset: 'pro', includeBaseProtocol: true,
    customPromptOverride: '【整段替换】只有我', workspacePromptMode: 'custom', customPromptBehavior: 'replace',
  });
  assert.equal(replaced, '【整段替换】只有我', 'replace 模式必须整段替换初始提示');
}

// 5.3 workspace 模式：注入【工作区上下文规则】段；空文档静音降级
{
  const out = presetsModule.assembleWritingPrompt({
    activePreset: 'pure', includeBaseProtocol: true,
    workspacePromptMode: 'workspace', workspaceDocs: '## AGENTS.md\n本工作区规则A',
  });
  assert.match(out, /【工作区上下文规则】/, 'workspace 模式必须包含段头');
  assert.match(out, /本工作区规则A/, 'workspace 模式必须包含工作区文档内容');
  const degraded = presetsModule.assembleWritingPrompt({
    activePreset: 'pro', includeBaseProtocol: true, workspacePromptMode: 'workspace', workspaceDocs: '',
  });
  assert.ok(!degraded.includes('【工作区上下文规则】'), '空工作区文档必须静音降级为仅初始积木');
}

// 5.4 readWorkspaceDocs 真实文件系统：顺序、去重、空目录降级、64KB 截断
{
  assert.equal(typeof hostModule.readWorkspaceDocs, 'function', '宿主模块必须导出 readWorkspaceDocs');
  assert.equal(hostModule.resolveWorkspacePromptMode({ workspacePromptMode: 'workspace' }), 'workspace', 'resolveWorkspacePromptMode 解包正常');

  const wsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-ws-'));
  fs.writeFileSync(path.join(wsDir, 'AGENTS.md'), '# agents\n协作规则', 'utf8');
  fs.writeFileSync(path.join(wsDir, 'CLAUDE.md'), '# agents\n协作规则', 'utf8'); // 与 AGENTS.md 同内容，应去重
  fs.mkdirSync(path.join(wsDir, 'memory'));
  fs.writeFileSync(path.join(wsDir, 'memory', 'b.md'), '记忆B', 'utf8');

  const docs = hostModule.readWorkspaceDocs(wsDir);
  assert.match(docs, /## AGENTS\.md/, '必须包含 AGENTS.md 段');
  assert.ok(!docs.includes('## CLAUDE.md'), '与 AGENTS.md 同内容的 CLAUDE.md 必须去重');
  assert.match(docs, /## memory\/b\.md/, '必须包含 memory 目录文档');

  // 空目录 → 空串（静音降级）
  const emptyDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-ws-empty-'));
  assert.equal(hostModule.readWorkspaceDocs(emptyDir), '', '无文档目录必须返回空串');
  assert.equal(hostModule.readWorkspaceDocs(undefined), '', '无 cwd 必须返回空串');

  // 超限截断：追加 70KB rules.md，总量超 64KB 上限
  fs.writeFileSync(path.join(wsDir, 'rules.md'), 'x'.repeat(70 * 1024), 'utf8');
  const big = hostModule.readWorkspaceDocs(wsDir);
  assert.ok(big.includes('已截断'), '超限必须注明截断');
  assert.ok(Buffer.byteLength(big, 'utf8') <= hostModule.WORKSPACE_DOCS_MAX_BYTES + 100, '截断后总字节不得超上限（含说明）');

  // 性能与代理对边界防回归：2MB 含多字节汉字与 Emoji 的文档必须在 100ms 内完成 O(1) 截断，且末尾无 U+FFFD 或孤立代理项
  fs.writeFileSync(path.join(wsDir, 'rules.md'), '设定🖋️章节'.repeat(200 * 1024), 'utf8');
  fs.mkdirSync(path.join(wsDir, 'rules'), { recursive: true });
  fs.writeFileSync(path.join(wsDir, 'rules', 'z-tail.md'), '截断后不应再拼入后续文件', 'utf8');
  const t0 = Date.now();
  const huge = hostModule.readWorkspaceDocs(wsDir);
  const elapsedMs = Date.now() - t0;
  assert.ok(elapsedMs < 200, `超大工作区文档截断必须为 O(1) 级（实际耗时 ${elapsedMs}ms）`);
  assert.ok(!huge.includes('\uFFFD'), 'UTF-8 字节截断不得产生 U+FFFD 乱码');
  assert.ok(!huge.includes('截断后不应再拼入后续文件'), '触发 64KB 截断后必须立即停止拼接后续文件');

  // 5.5 变量 provider 接收 AssembleContext：有 cwd 注入工作区段，无 cwd 降级
  const ctxWs = createMockContext();
  hostModule.apply(ctxWs, { activePreset: 'pro', includeBaseProtocol: true, workspacePromptMode: 'workspace' });
  const provider = ctxWs.systemPrompt.variables.get('writing_active_brick');
  assert.equal(typeof provider, 'function', '变量 provider 必须已注册');
  const withCwd = provider({ agent: { session: { header: { cwd: wsDir } } } });
  assert.match(withCwd, /【工作区上下文规则】/, '有 cwd 时必须注入工作区段');
  assert.match(withCwd, /协作规则/, '有 cwd 时必须含 AGENTS.md 内容');
  const noCwd = provider({});
  assert.ok(!noCwd.includes('【工作区上下文规则】'), '无 cwd 时必须静音降级');
  assert.match(noCwd, /【当前职能：职业写手】/, '降级后初始积木保持完好');

  fs.rmSync(wsDir, { recursive: true, force: true });
  fs.rmSync(emptyDir, { recursive: true, force: true });
}

console.log('✓ [Test 5 通过] 三模式矩阵（off/custom-append/custom-replace/workspace）、静音降级、64KB O(1) 截断与 provider 上下文注入验证完成。');

// ═══════════════════════════════════════════════════════════════
// [Test 6] file-butler 文件管理积木：注册、真实文件系统功能与 yml 挂载
// ═══════════════════════════════════════════════════════════════
{
  const butler = await import('../dist/file-butler.js');
  assert.equal(butler.name, 'file-butler', 'file-butler.name 必须为 file-butler');
  assert.deepEqual(butler.inject, ['tools', 'fs'], 'file-butler.inject 必须为 [tools, fs]');

  const registered = [];
  const butlerCtx = {
    tools: { register: (tool) => registered.push(tool) },
    fs: {
      resolve: async (p) => {
        const abs = path.resolve(String(p));
        return { displayPath: abs, targetKey: abs };
      },
      processPath: (t) => t.targetKey,
    },
  };
  butler.apply(butlerCtx);
  const names = registered.map((t) => t.name);
  assert.deepEqual(names.sort(), ['copy_file', 'move_file', 'stat_file', 'trash_file'], `必须注册四工具（实际 ${names}）`);
  const byName = Object.fromEntries(registered.map((t) => [t.name, t]));
  assertHostToolContract(registered);

  // 真实文件系统功能实测（隔离 tmp 目录）
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'file-butler-test-'));
  const content = '# 测试稿\n中文内容 🖋️ 与 "引号"\n';
  fs.writeFileSync(path.join(dir, 'a.md'), content, 'utf8');
  const exec = (tool, args) => tool.execute(args, { signal: undefined });

  // copy：自动建父目录 + 内容逐字保真
  const copyRes = await exec(byName.copy_file, { file_path: path.join(dir, 'a.md'), destination: path.join(dir, 'sub', 'b.md') });
  assert.equal(fs.readFileSync(path.join(dir, 'sub', 'b.md'), 'utf8'), content, 'copy_file 内容必须逐字一致');
  assert.equal(copyRes.bytes, Buffer.byteLength(content), 'copy_file 必须返回字节数');

  // copy 默认拒绝覆盖已存在目标（防数据丢失）；显式 overwrite:true 才允许覆盖
  await assert.rejects(
    () => exec(byName.copy_file, { file_path: path.join(dir, 'a.md'), destination: path.join(dir, 'sub', 'b.md') }),
    /exist/i, '未传 overwrite 时必须默认拒绝覆盖已存在目标',
  );
  await exec(byName.copy_file, { file_path: path.join(dir, 'a.md'), destination: path.join(dir, 'sub', 'b.md'), overwrite: true });
  assert.equal(fs.readFileSync(path.join(dir, 'sub', 'b.md'), 'utf8'), content, 'overwrite:true 覆盖后目标内容必须等于源内容');

  // move：源消失、目标出现
  await exec(byName.move_file, { file_path: path.join(dir, 'sub', 'b.md'), destination: path.join(dir, 'c.md') });
  assert.ok(!fs.existsSync(path.join(dir, 'sub', 'b.md')), 'move 后源必须消失');
  assert.equal(fs.readFileSync(path.join(dir, 'c.md'), 'utf8'), content, 'move 后内容必须保真');

  // move 防静默覆盖：目标文件已存在且未传 overwrite:true 时必须报错保护原目标文件
  await assert.rejects(
    () => exec(byName.move_file, { file_path: path.join(dir, 'a.md'), destination: path.join(dir, 'c.md') }),
    /exist/i, 'move_file 默认不得静默覆盖已存在的目标文件',
  );

  // move / copy 目标传入已存在目录名时，自动将文件移入/复制到该目录下同名文件
  const archiveDir = path.join(dir, 'archive');
  fs.mkdirSync(archiveDir);
  const moveDirRes = await exec(byName.move_file, { file_path: path.join(dir, 'c.md'), destination: archiveDir });
  assert.equal(moveDirRes.destination, path.join(archiveDir, 'c.md'), 'destination 为已存在目录时应自动拼入文件名');
  assert.equal(fs.readFileSync(path.join(archiveDir, 'c.md'), 'utf8'), content);

  // stat：元数据字段
  const statRes = await exec(byName.stat_file, { file_path: path.join(archiveDir, 'c.md') });
  assert.equal(statRes.size_bytes, Buffer.byteLength(content), 'stat size_bytes 必须正确');
  assert.ok(statRes.created && statRes.modified, 'stat 必须返回时间字段');

  // trash：同秒/同毫秒连续删除不同子目录下的同名文件不得互相覆盖，且测试后清理回收站残留
  const sameName2 = path.join(dir, 'c.md');
  fs.writeFileSync(sameName2, '第二份同名文件', 'utf8');
  const trashRes1 = await exec(byName.trash_file, { file_path: path.join(archiveDir, 'c.md') });
  const trashRes2 = await exec(byName.trash_file, { file_path: sameName2 });
  assert.notEqual(trashRes1.trash_path, trashRes2.trash_path, '同秒删除同名文件必须生成不同回收站路径');
  assert.equal(fs.readFileSync(trashRes1.trash_path, 'utf8'), content, '第一份进回收站的文件不得被第二份覆盖');
  assert.equal(fs.readFileSync(trashRes2.trash_path, 'utf8'), '第二份同名文件', '第二份进回收站的文件内容必须完整');
  fs.rmSync(trashRes1.trash_path, { force: true });
  fs.rmSync(trashRes2.trash_path, { force: true });

  // 底座准则同步引用四工具
  {
    const ctx = createMockContext();
    hostModule.apply(ctx, { activePreset: 'pro', includeBaseProtocol: true });
    const rendered = ctx.systemPrompt.render('{{writing_active_brick}}');
    for (const t of ['copy_file', 'move_file', 'trash_file']) {
      assert.ok(rendered.includes(t), `底座准则必须说明 ${t}（file-butler 已挂载）`);
    }
  }

  // yml：五个 pure-fs 组均挂载 file-butler 行
  const patchText = fs.readFileSync(path.join(__dirname, '../cordis.patch.yml'), 'utf8');
  const butlerMounts = (patchText.match(/chuanban-dsh-writingset\/file-butler/g) || []).length;
  assert.ok(butlerMounts >= 5, `五个预设的 pure-fs 组均须挂载 file-butler（实际 ${butlerMounts} 处）`);
  // 内联准则块缩进防回归：字面量块内的准则行必须保持块内缩进，顶格行会终止 YAML 块
  assert.ok(!/^(?:\d)\. [^\n]/m.test(fs.readFileSync(path.join(__dirname, '../cordis.patch.yml'), 'utf8')), 'cordis.patch.yml 字面量块内不得出现顶格准则行（YAML 块提前终止）');

  fs.rmSync(dir, { recursive: true, force: true });
}
console.log('✓ [Test 6 通过] file-butler 四工具注册、真实文件系统往返（复制/防覆盖/目录目标/元数据/回收站防碰撞）与 yml 挂载验证完成。');

// ═══════════════════════════════════════════════════════════════
// [Test 7] doc-bridge Word↔md 单向文档桥：注册、真实往返、第三方校验与挂载
// ═══════════════════════════════════════════════════════════════
{
  const bridge = await import('../dist/doc-bridge.js');
  assert.equal(bridge.name, 'doc-bridge', 'doc-bridge.name 必须为 doc-bridge');
  assert.deepEqual(bridge.inject, ['tools', 'fs'], 'doc-bridge.inject 必须为 [tools, fs]');

  const registered = [];
  const bridgeCtx = {
    tools: { register: (tool) => registered.push(tool) },
    fs: {
      resolve: async (p) => {
        const abs = path.resolve(String(p));
        return { displayPath: abs, targetKey: abs };
      },
      processPath: (t) => t.targetKey,
    },
  };
  bridge.apply(bridgeCtx);
  assert.deepEqual(registered.map((x) => x.name).sort(), ['convert_document', 'export_document'], '必须注册 convert_document 与 export_document');
  const byName = Object.fromEntries(registered.map((x) => [x.name, x]));
  assertHostToolContract(registered);
  const exec = (tool, args) => tool.execute(args, { signal: undefined });

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'doc-bridge-test-'));
  const md = '# 第一章 初雪\n\n雪落下来的时候，她正在写信。\n\n- 检查炉火\n- 喂猫\n- **重要**：锁好后门\n\n## 1.1 转折\n\n"你回来了。"她说。\n\n含转义：a < b & c > d。\n';
  const mdPath = path.join(dir, 'story.md');
  fs.writeFileSync(mdPath, md, 'utf8');

  // export：md → 新建 docx
  const exp = await exec(byName.export_document, { file_path: mdPath });
  const docxPath = path.join(dir, 'story.docx');
  assert.ok(fs.existsSync(docxPath), 'export 后 docx 必须存在');
  assert.equal(exp.destination, docxPath, 'export 默认目标应为同名 .docx');

  // 第三方独立校验：macOS 走 textutil；Windows 走 .NET ZipFile + 严格 [xml] XML 1.0 解析器
  const verifyDocxIndependently = (filePath) => {
    if (process.platform === 'darwin') {
      return execSync(`textutil -convert txt -stdout "${filePath}"`, { encoding: 'utf8' });
    }
    if (process.platform === 'win32') {
      const psScript = [
        '[Console]::OutputEncoding = [System.Text.Encoding]::UTF8',
        'Add-Type -AssemblyName System.IO.Compression.FileSystem',
        `$z = [System.IO.Compression.ZipFile]::OpenRead('${filePath.replace(/'/g, "''")}')`,
        'try {',
        '  $required = @("[Content_Types].xml", "_rels/.rels", "word/_rels/document.xml.rels", "word/styles.xml", "word/document.xml")',
        '  foreach ($r in $required) {',
        '    $e = $z.GetEntry($r)',
        '    if ($null -eq $e) { throw "Missing OOXML entry: $r" }',
        '    $sr = New-Object System.IO.StreamReader($e.Open(), [System.Text.Encoding]::UTF8)',
        '    try { [xml]$null = $sr.ReadToEnd() } finally { $sr.Dispose() }',
        '  }',
        '  $docEntry = $z.GetEntry("word/document.xml")',
        '  $sr = New-Object System.IO.StreamReader($docEntry.Open(), [System.Text.Encoding]::UTF8)',
        '  try { [xml]$doc = $sr.ReadToEnd() } finally { $sr.Dispose() }',
        '  $ns = New-Object System.Xml.XmlNamespaceManager($doc.NameTable)',
        '  $ns.AddNamespace("w", "http://schemas.openxmlformats.org/wordprocessingml/2006/main")',
        '  $nodes = $doc.SelectNodes("//w:t", $ns)',
        '  ($nodes | ForEach-Object { $_.InnerText }) -join "`n"',
        '} finally { $z.Dispose() }',
      ].join('; ');
      return execSync(`powershell -NoProfile -NonInteractive -Command "${psScript.replace(/"/g, '\\"')}"`, { encoding: 'utf8' });
    }
    const raw = fs.readFileSync(filePath);
    const xml = bridge.zipRead(raw, 'word/document.xml')?.toString('utf8') ?? '';
    assert.ok(!/[\x00-\x08\x0B\x0C\x0E-\x1F]/.test(xml), 'word/document.xml 不得含非法 XML 1.0 控制字符');
    return bridge.documentXmlToMarkdown(xml, bridge.headingLevelsFromStyles(bridge.zipRead(raw, 'word/styles.xml')?.toString('utf8')));
  };
  const text = verifyDocxIndependently(docxPath);
  for (const s of ['第一章 初雪', '喂猫', 'a < b & c > d', '1.1 转折']) {
    assert.ok(text.includes(s), `独立解析器必须从导出的 docx 读出「${s}」`);
  }

  // convert：docx → md，往返结构等价
  const conv = await exec(byName.convert_document, { file_path: docxPath });
  const backPath = path.join(dir, 'story.converted.md');
  assert.equal(conv.destination, backPath, '目标 .md 已存在时 convert 必须避让为 .converted.md（不覆盖源 md）');
  const back = fs.readFileSync(backPath, 'utf8');
  const keep = (s) => s.split('\n').filter((l) => l.trim());
  assert.deepEqual(keep(back), keep(md.replace(/\*\*/g, '')), 'md→docx→md 往返后行集合必须等价');
  assert.ok(conv.preview.includes('第一章'), 'convert 必须返回预览');

  // 核心设计不变量防回归：当原 story.docx 已存在时，再次对 story.md 调用 export_document（不传 destination）
  // 绝不能覆盖原 story.docx，必须自动避让生成 story.exported.docx
  const originalDocxBytes = fs.readFileSync(docxPath);
  fs.writeFileSync(mdPath, md + '\n新增结尾段（含非法XML控制符\x0c换页与\x0b垂直制表）。\n', 'utf8');
  const exp2 = await exec(byName.export_document, { file_path: mdPath });
  assert.equal(exp2.destination, path.join(dir, 'story.exported.docx'), '同名原 .docx 已存在时，export_document 必须自动避让为 .exported.docx');
  assert.deepEqual(fs.readFileSync(docxPath), originalDocxBytes, '原 .docx 必须一字节未动');
  const text2 = verifyDocxIndependently(exp2.destination);
  assert.ok(text2.includes('新增结尾段（含非法XML控制符换页与垂直制表）。'), 'XML 1.0 非法控制字符必须被安全剥除且导出文档可读');

  // convert 防数据丢失：已编辑的 story.md 存在时，再次 convert 原 docx 不得静默覆盖它
  const conv2 = await exec(byName.convert_document, { file_path: docxPath });
  assert.match(path.basename(conv2.destination), /^story\.converted(-\d+)?\.md$/, 'convert 避让目标必须是 .converted 变体');
  assert.ok(fs.readFileSync(mdPath, 'utf8').includes('新增结尾段'), '已编辑的 .md 必须原样保留（不被重新转换覆盖）');

  // OOXML 解析边缘防回归：大写 Heading 1、十六进制实体 &#x2014;、标题内 <w:br/> 软回车、取消编号 <w:numId w:val="0"/>、代理区实体
  const edgeStyles = '<w:styles><w:style w:type="paragraph" w:styleId="H2Custom"><w:name w:val="Heading 2"/></w:style></w:styles>';
  const edgeLevels = bridge.headingLevelsFromStyles(edgeStyles);
  assert.equal(edgeLevels.get('H2Custom'), 2, '必须兼容 WPS/LibreOffice 大写 Heading N 样式名');
  const edgeDocXml = [
    '<w:document><w:body>',
    '<w:p><w:pPr><w:pStyle w:val="H2Custom"/></w:pPr><w:r><w:t>第四章</w:t><w:br/><w:t>风雨&#x2014;欲来</w:t></w:r></w:p>',
    '<w:p><w:pPr><w:numPr><w:numId w:val="0"/></w:numPr></w:pPr><w:r><w:t>取消过编号的普通正文段</w:t></w:r></w:p>',
    '</w:body></w:document>',
  ].join('');
  const edgeMd = bridge.documentXmlToMarkdown(edgeDocXml, edgeLevels);
  assert.match(edgeMd, /^## 第四章 风雨—欲来$/m, '标题内软回车必须合并为单行且十六进制实体 &#x2014; 必须正确解码');
  assert.match(edgeMd, /^取消过编号的普通正文段$/m, 'w:numId val="0" 的段落不得被误判为无序列表');
  const surrogateMd = bridge.documentXmlToMarkdown('<w:document><w:body><w:p><w:r><w:t>孤&#xD800;代理</w:t></w:r></w:p></w:body></w:document>', new Map());
  assert.ok(!JSON.stringify(surrogateMd).includes('ud800'), '代理区实体不得解码为孤立代理项（会产生非法 XML）');

  // TS 源码镜像防回归：所有 src/*.ts 不得出现重复修饰符（如 export export）
  for (const tsFile of ['src/index.ts', 'src/presets.ts', 'src/file-butler.ts', 'src/doc-bridge.ts']) {
    const tsContent = fs.readFileSync(path.join(ROOT_DIR, tsFile), 'utf8');
    assert.doesNotMatch(tsContent, /\bexport\s+export\b/, `${tsFile} 不得包含重复的 export 语法错误`);
  }

  // 底座准则引用两工具
  {
    const ctx = createMockContext();
    hostModule.apply(ctx, { activePreset: 'pro', includeBaseProtocol: true });
    const rendered = ctx.systemPrompt.render('{{writing_active_brick}}');
    for (const toolName of ['convert_document', 'export_document']) {
      assert.ok(rendered.includes(toolName), `底座准则必须说明 ${toolName}`);
    }
  }

  // yml：五个 pure-fs 组均挂载 doc-bridge 行
  const patchText = fs.readFileSync(path.join(__dirname, '../cordis.patch.yml'), 'utf8');
  const mounts = (patchText.match(/chuanban-dsh-writingset\/doc-bridge/g) || []).length;
  assert.ok(mounts >= 5, `五个预设的 pure-fs 组均须挂载 doc-bridge（实际 ${mounts} 处）`);

  fs.rmSync(dir, { recursive: true, force: true });
}
console.log('✓ [Test 7 通过] doc-bridge 双工具注册、md→docx（跨平台独立 OOXML 校验）→md 往返等价、双向防覆盖（docx/md）与 OOXML 边缘防回归验证完成。');

// ═══════════════════════════════════════════════════════════════
// [Test 8] DSH 0.3.0-rc.2 漂移修复与 Windows 路径安全专项防回归
// ═══════════════════════════════════════════════════════════════
{
  const patchText = fs.readFileSync(path.join(__dirname, '../cordis.patch.yml'), 'utf8');
  const applyPatchFalse = (patchText.match(/applyPatch:\s*false/g) || []).length;
  const readImageFalse = (patchText.match(/readImage:\s*false/g) || []).length;
  assert.ok(applyPatchFalse >= 5, `五个预设的 tool-fs 均须显式关闭 applyPatch: false（防 0.3.0 渗出带删文件能力的 apply_patch，实际 ${applyPatchFalse} 处）`);
  assert.ok(readImageFalse >= 5, `五个预设的 tool-fs 均须显式关闭 readImage: false（实际 ${readImageFalse} 处）`);

  // workingDirectory 优先于 session.header.cwd（DSH 0.3.0 契约）
  const wdDir = fs.mkdtempSync(path.join(os.tmpdir(), 'writing-wd-030-'));
  const oldDir = fs.mkdtempSync(path.join(os.tmpdir(), 'writing-old-022-'));
  fs.writeFileSync(path.join(wdDir, 'AGENTS.md'), '来自 workingDirectory 的中文写作设定', 'utf8');
  fs.writeFileSync(path.join(oldDir, 'AGENTS.md'), '旧 header.cwd 不应被命中', 'utf8');
  {
    const baseCtx = createMockContext();
    const fakeSession = { id: 's-030', header: { cwd: oldDir } };
    const ctx030 = {
      ...baseCtx,
      get: (service) => (service === 'workingDirectory' ? { get: (s) => (s === fakeSession ? wdDir : undefined) } : undefined),
    };
    hostModule.apply(ctx030, { activePreset: 'pro', includeBaseProtocol: true, workspacePromptMode: 'workspace' });
    const rendered = ctx030.systemPrompt.render('{{writing_active_brick}}', { agent: { session: fakeSession } });
    assert.ok(rendered.includes('来自 workingDirectory 的中文写作设定'), '0.3.0 workspace 模式必须优先读取 ctx.workingDirectory.get(session)');
    assert.ok(!rendered.includes('旧 header.cwd 不应被命中'), '存在 workingDirectory 时不得落回过时的 header.cwd');
  }

  // file-butler & doc-bridge 必须将 workingDirectory.ensure(exec.agent, exec.signal) 作为 { cwd, signal } 透传给 ctx.fs.resolve
  const butler = await import('../dist/file-butler.js');
  const bridge = await import('../dist/doc-bridge.js');
  const butlerTools = [];
  const bridgeTools = [];
  const resolveCalls = [];
  const mockFsWithCwd = {
    resolve: async (raw, opts) => {
      resolveCalls.push({ raw, opts });
      const rawStr = String(raw);
      // 跨平台测试兼容：POSIX 下不将 Windows 盘符绝对路径（如 C:\）或 UNC 路径（\\server\share）当作相对路径拼接到 cwd
      const isWinAbs = /^[a-zA-Z]:[\\/]/.test(rawStr) || /^\\\\[^\\]+\\[^\\]+/.test(rawStr);
      const abs = isWinAbs ? rawStr : (opts?.cwd ? path.resolve(opts.cwd, rawStr) : path.resolve(rawStr));
      return { displayPath: abs, targetKey: abs };
    },
    processPath: (t) => t.targetKey,
  };
  const mockWd = { ensure: async () => wdDir, get: () => wdDir };
  const sharedCtx = {
    fs: mockFsWithCwd,
    get: (k) => (k === 'workingDirectory' ? mockWd : undefined),
  };
  butler.apply({ ...sharedCtx, tools: { register: (t) => butlerTools.push(t) } });
  bridge.apply({ ...sharedCtx, tools: { register: (t) => bridgeTools.push(t) } });
  const fbMap = Object.fromEntries(butlerTools.map((t) => [t.name, t]));
  const dbMap = Object.fromEntries(bridgeTools.map((t) => [t.name, t]));

  const ac = new AbortController();
  const execCtx = { agent: { session: { header: { cwd: oldDir } } }, signal: ac.signal };

  // 相对路径（含中文文件名 + CRLF 行尾）通过 workingDirectory 解析并完成全往返
  const cnMdName = '第二章 霜降.md';
  fs.writeFileSync(path.join(wdDir, cnMdName), '# 第二章 霜降\r\n\r\n窗外有霜。\r\n\r\n- 添炭\r\n- 煮茶\r\n', 'utf8');
  const st = await fbMap.stat_file.execute({ file_path: cnMdName }, execCtx);
  assert.equal(st.path, path.join(wdDir, cnMdName), 'file-butler 相对路径必须按会话 workingDirectory 解析');
  assert.equal(resolveCalls.at(-1)?.opts?.cwd, wdDir, 'file-butler 必须向 ctx.fs.resolve 传递 { cwd }');
  assert.equal(resolveCalls.at(-1)?.opts?.signal, ac.signal, 'file-butler 必须向 ctx.fs.resolve 传递 { signal }');

  const expCn = await dbMap.export_document.execute({ file_path: cnMdName }, execCtx);
  assert.equal(expCn.destination, path.join(wdDir, '第二章 霜降.docx'), 'doc-bridge 中文相对路径 export 必须落在会话工作区');
  const convCn = await dbMap.convert_document.execute({ file_path: '第二章 霜降.docx' }, execCtx);
  const backCn = fs.readFileSync(convCn.destination, 'utf8');
  assert.ok(backCn.includes('# 第二章 霜降') && backCn.includes('窗外有霜。') && backCn.includes('- 添炭'), 'doc-bridge 必须正确处理 CRLF 行尾与中文文件名往返');

  // 根目录/盘符根目录/UNC 根目录垃圾桶保护 + Windows 大小写同路径保护
  await assert.rejects(() => fbMap.trash_file.execute({ file_path: 'C:\\' }, execCtx), /root|invalid/i, 'trash_file 必须拒绝删除 Windows 盘符根目录 C:\\');
  await assert.rejects(() => fbMap.trash_file.execute({ file_path: '\\\\server\\share' }, execCtx), /root|invalid/i, 'trash_file 必须拒绝删除 Windows UNC 共享根目录 \\\\server\\share');
  await assert.rejects(() => fbMap.trash_file.execute({ file_path: '/' }, execCtx), /root|invalid/i, 'trash_file 必须拒绝删除 POSIX 根目录 /');
  if (process.platform === 'win32') {
    await assert.rejects(
      () => fbMap.copy_file.execute({ file_path: path.join(wdDir, 'AGENTS.md'), destination: path.join(wdDir, 'agents.md') }, execCtx),
      /same path/i,
      'Windows 下 copy_file 必须拦截仅大小写不同的同路径覆写',
    );
  }

  fs.rmSync(wdDir, { recursive: true, force: true });
  fs.rmSync(oldDir, { recursive: true, force: true });

  // 客户端面板原生复选框强调色跟随主题业务色（避免冷蓝渗出）
  const panelSrc = fs.readFileSync(path.join(ROOT_DIR, 'src/client/panel.js'), 'utf8');
  assert.ok(panelSrc.includes("accentColor: 'var(--dsw-alias-state-business-primary)'"), 'panel.js 复选框必须使用主题业务色 accentColor');
}
console.log('✓ [Test 8 通过] DSH 0.3.0-rc.2 漂移修复（applyPatch:false / workingDirectory 透传 / Windows 盘符与大小写保护 / CRLF 中文往返）验证完成。');

console.log('\n' + '='.repeat(70));
console.log('🎉 所有自检测试项全部通过 (All tests passed successfully)!');
console.log('='.repeat(70));
