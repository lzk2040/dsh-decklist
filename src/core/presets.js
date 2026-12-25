import { isOfficialPackage } from './dsh-env.js';

const CODING_KEYWORD_RE = /git|code|dev|debug|doctor|checkup|test|lint|diff/i;

function matchesCodingHeuristic(plugin) {
  if (typeof plugin.name === 'string' && CODING_KEYWORD_RE.test(plugin.name)) {
    return true;
  }
  const keywords = plugin?.pkg?.keywords;
  if (Array.isArray(keywords)) {
    return keywords.some((kw) => typeof kw === 'string' && CODING_KEYWORD_RE.test(kw));
  }
  return false;
}

function uniqueSortedNames(plugins) {
  return [...new Set(plugins.map((p) => p.name).filter((n) => typeof n === 'string' && n.length > 0))]
    .sort((a, b) => a.localeCompare(b));
}

/**
 * Build the 4 safe built-in presets without hardcoding third-party npm packages.
 * @param {{ plugins?: Array<{ name: string, official?: boolean, pkg?: { keywords?: string[] } }> }} [profileCtx]
 */
export function getBuiltInPresets(profileCtx) {
  const installed = Array.isArray(profileCtx?.plugins) ? profileCtx.plugins : [];
  const nonOfficial = installed.filter(
    (plugin) => plugin && typeof plugin.name === 'string' && !plugin.official && !isOfficialPackage(plugin.name)
  );

  const allInstalledPlugins = uniqueSortedNames(nonOfficial);
  const codingAutoPlugins = uniqueSortedNames(nonOfficial.filter(matchesCodingHeuristic));

  return [
    {
      id: 'core-only',
      kind: 'dynamic-scene',
      name: 'Core Only',
      description: 'Disable optional third-party plugins while keeping official, self, and pinned plugins enabled.',
      plugins: [],
    },
    {
      id: 'all-installed',
      kind: 'dynamic-scene',
      name: 'All Installed',
      description: 'Enable all non-official installed plugins in the current profile.',
      plugins: allInstalledPlugins,
    },
    {
      id: 'coding-auto',
      kind: 'dynamic-scene',
      name: 'Coding Auto',
      description: 'Automatically enable installed non-official plugins matching coding, debug, test, lint, diff, or checkup keywords.',
      plugins: codingAutoPlugins,
    },
    {
      id: 'sister-safety-demo',
      kind: 'static-decklist',
      name: 'Sister Safety Demo',
      description: 'Sample decklist.v1 containing only @qingfeng155/dsh-checkup.',
      decklist: {
        schemaVersion: 1,
        id: 'sister-safety-demo',
        name: 'Sister Safety Demo',
        description: 'Sample safety decklist containing only @qingfeng155/dsh-checkup.',
        tags: ['safety', 'diagnostics', 'demo'],
        plugins: [
          {
            package: '@qingfeng155/dsh-checkup',
            version: '^0.4.0',
            cordisId: 'dsh-checkup',
          },
        ],
      },
    },
  ];
}
