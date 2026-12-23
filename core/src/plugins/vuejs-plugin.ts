import { AnalyzerPlugin } from "../types.js";
import { t } from "../ast-utils.js";
import { fileExists, hasCommand, packageRoot } from "../plugin-utils.js";
import path from "pathe";

const VUE_CONFIG_FILES = ["vue.config.js", "vue.config.ts", "vue.config.cjs", "vue.config.mjs"];

const VUE_PACKAGES = [
  "vue",
  "vue-router",
  "pinia",
  "vuex",
  "vue-class-component",
  "vue-property-decorator",
  "@vue/compiler-sfc",
  "@vue/runtime-core",
  "@vue/server-renderer",
  "@vueuse/core",
  "vue-demi",
];

const VUE_OPTION_KEYS = new Set([
  "props",
  "emits",
  "data",
  "methods",
  "computed",
  "watch",
  "setup",
  "components",
  "directives",
  "filters",
  "mixins",
  "extends",
  "provide",
  "inject",
  "model",
  "render",
  "beforeCreate",
  "created",
  "beforeMount",
  "mounted",
  "beforeUpdate",
  "updated",
  "beforeDestroy",
  "destroyed",
  "beforeUnmount",
  "unmounted",
  "activated",
  "deactivated",
  "errorCaptured",
]);

const VUE2_GLOBAL_METHODS = new Set([
  "use",
  "component",
  "directive",
  "filter",
  "mixin",
  "extend",
]);

const VUE_COMPOSITION_APIS = new Set([
  // Lifecycle hooks
  "onMounted",
  "onUpdated",
  "onUnmounted",
  "onBeforeMount",
  "onBeforeUpdate",
  "onBeforeUnmount",
  "onActivated",
  "onDeactivated",
  "onErrorCaptured",
  "onRenderTracked",
  "onRenderTriggered",
  // Reactivity core & utilities
  "ref",
  "reactive",
  "computed",
  "watch",
  "watchEffect",
  "watchPostEffect",
  "watchSyncEffect",
  "provide",
  "inject",
  "toRef",
  "toRefs",
  "unref",
  "shallowRef",
  "shallowReactive",
  "readonly",
  // Compiler macros
  "defineComponent",
  "defineProps",
  "defineEmits",
  "defineExpose",
  "defineOptions",
  "defineSlots",
  "defineModel",
  "withDefaults",
  // Vue Router / Pinia
  "useRouter",
  "useRoute",
  "defineStore",
  "useStore",
]);

export const VueJsPlugin: AnalyzerPlugin = {
  name: "vuejs-plugin",
  version: "1.2.0",

  detect: async (adapter) => {
    const pkg = await adapter.readJson("package.json");
    if (pkg) {
      const allDeps = {
        ...pkg.dependencies,
        ...pkg.devDependencies,
        ...pkg.peerDependencies,
      };
      if (VUE_PACKAGES.some((pkgName) => pkgName in allDeps)) {
        return true;
      }
    }

    for (const configFile of VUE_CONFIG_FILES) {
      if (await fileExists(adapter, configFile)) return true;
    }

    return (await fileExists(adapter, "src/App.vue")) || (await fileExists(adapter, "App.vue"));
  },

  lifecycle: {
    onProjectInit: async (adapter) => {
      const pkg = await adapter.readJson("package.json");
      const allDeps = {
        ...pkg?.dependencies,
        ...pkg?.devDependencies,
        ...pkg?.peerDependencies,
      };

      const hasVueDep = VUE_PACKAGES.some((p) => p in allDeps);

      let hasConfigFile = false;
      for (const configFile of VUE_CONFIG_FILES) {
        if (await fileExists(adapter, configFile)) {
          hasConfigFile = true;
          adapter.markAsUsed(configFile);
          break;
        }
      }

      // Safeguard installed Vue ecosystem packages in package.json
      if (hasVueDep && !adapter.hasFramework("nuxt")) {
        adapter.declareFramework("vue");
        // Do not treat a manifest entry as usage evidence.
      }

      // Track npm scripts invoking Vue CLI or Nuxt
      if (pkg?.scripts) {
        for (const [scriptName, scriptContent] of Object.entries(pkg.scripts)) {
          if (typeof scriptContent === "string" && hasCommand(scriptContent, ["vue-cli-service"])) {
            adapter.markAsUsed("package.json", `scripts:${scriptName}`);
          }
        }
      }

      if (hasConfigFile && !hasVueDep) {
        adapter.emitFinding({
          rule: "missing-dependency",
          severity: "error",
          confidence: "high",
          file: "package.json",
          message: "Vue configuration found but 'vue' is not listed in package.json.",
          evidence: { hasConfigFile },
        });
      }
    },

    onFileStart: (fileId, adapter) => {
      const normalized = fileId.replace(/\\/g, "/");
      const basename = path.basename(normalized);

      // 1. We no longer mark all .vue files as used by default.
      // They are protected via AST analysis in onASTNode if they are imported,
      // or via template tag extraction in the parser.
      if (normalized.endsWith(".vue")) {
        adapter.markPackageAsUsed("vue");
      }

      // 2. Vue / Nuxt config files
      if (VUE_CONFIG_FILES.includes(basename)) {
        adapter.markAsUsed(fileId);
        adapter.markPackageAsUsed("vue");
      }
    },

    onASTNode: (node, fileId, adapter) => {
      const normalized = fileId.replace(/\\/g, "/");

      // 1. Detect ESM imports from Vue packages
      if (t.isImportDeclaration(node)) {
        const source = node.source.value;
        const pkgName = packageRoot(source);
        if (
          VUE_PACKAGES.includes(pkgName) ||
          pkgName.startsWith("@vue/") ||
          pkgName.startsWith("vue-")
        ) {
          adapter.markPackageAsUsed(pkgName);
          adapter.markAsUsed(fileId);
        }
      }

      // 2. Detect Vue Composition API & Compiler Macro invocations
      if (t.isCallExpression(node) && t.isIdentifier(node.callee)) {
        const apiName = node.callee.name;
        if (VUE_COMPOSITION_APIS.has(apiName)) {
          adapter.markAsUsed(fileId);
          adapter.markPackageAsUsed("vue");
        }
      }

      // 3. Handle <script setup> implicit top-level exports in .vue files
      if (t.isProgram(node) && normalized.endsWith(".vue")) {
        for (const statement of node.body) {
          if (t.isVariableDeclaration(statement)) {
            for (const declarator of statement.declarations) {
              if (t.isIdentifier(declarator.id)) {
                adapter.markAsUsed(fileId, declarator.id.name);
              }
            }
          } else if (t.isFunctionDeclaration(statement) && statement.id) {
            adapter.markAsUsed(fileId, statement.id.name);
          }
        }
      }

      // 4. Handle Vue 2/3 Options API: defineComponent({...}), Vue.extend({...}),
      //    Vue.component('name', {...}), and SFC `export default {...}`
      const markVueOptions = (obj: any) => {
        if (!obj || !t.isObjectExpression(obj)) return;
        for (const prop of obj.properties) {
          const propKeyName = (prop as any).key && t.isIdentifier((prop as any).key)
            ? (prop as any).key.name
            : null;
          if (propKeyName && VUE_OPTION_KEYS.has(propKeyName)) {
            adapter.markAsUsed(fileId, propKeyName);
          }
        }
      };

      if (
        t.isCallExpression(node) &&
        t.isIdentifier(node.callee) &&
        node.callee.name === "defineComponent" &&
        node.arguments.length > 0
      ) {
        markVueOptions(node.arguments[0]);
      }

      // Vue 2 global API calls: Vue.use(), Vue.component(), Vue.extend(), etc.
      if (
        t.isCallExpression(node) &&
        node.callee?.type === "MemberExpression" &&
        !node.callee.computed &&
        t.isIdentifier(node.callee.object) &&
        node.callee.object.name === "Vue" &&
        t.isIdentifier(node.callee.property) &&
        VUE2_GLOBAL_METHODS.has(node.callee.property.name)
      ) {
        adapter.markAsUsed(fileId);
        adapter.markPackageAsUsed("vue");
        if (node.callee.property.name === "extend") {
          markVueOptions(node.arguments[0]);
        } else if (node.callee.property.name === "component") {
          markVueOptions(node.arguments[1]);
        }
      }

      // Vue 2 root instantiation: `new Vue({ ... })`
      if (
        node.type === "NewExpression" &&
        t.isIdentifier(node.callee) &&
        node.callee.name === "Vue"
      ) {
        adapter.markAsUsed(fileId);
        adapter.markPackageAsUsed("vue");
        markVueOptions(node.arguments[0]);
      }

      // Vue 2 SFC Options API: `export default { props, methods, components, ... }`
      if (
        normalized.toLowerCase().endsWith(".vue") &&
        node.type === "ExportDefaultDeclaration" &&
        t.isObjectExpression(node.declaration)
      ) {
        markVueOptions(node.declaration);
      }
    },
  },
};

export default VueJsPlugin;
