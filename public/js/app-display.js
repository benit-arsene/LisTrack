(function (root) {
  const APP_BRANDS = [
    { name: 'Google Chrome', aliases: ['chrome', 'google chrome'], icon: 'chrome' },
    { name: 'Microsoft Edge', aliases: ['edge', 'msedge', 'microsoft edge', 'microsoftedge'], icon: 'edge' },
    { name: 'Firefox', aliases: ['firefox', 'mozilla firefox'], icon: 'firefox' },
    { name: 'Brave', aliases: ['brave', 'brave browser'], icon: 'brave' },
    { name: 'Visual Studio Code', aliases: ['code', 'vscode', 'visual studio code'], icon: 'vscode' },
    { name: 'Visual Studio', aliases: ['devenv', 'visual studio'], icon: 'visual-studio' },
    { name: 'Microsoft Word', aliases: ['winword', 'word', 'microsoft word'], icon: 'word' },
    { name: 'Microsoft Excel', aliases: ['excel', 'microsoft excel'], icon: 'excel' },
    { name: 'Microsoft PowerPoint', aliases: ['powerpnt', 'powerpoint', 'microsoft powerpoint'], icon: 'powerpoint' },
    { name: 'Microsoft Outlook', aliases: ['outlook', 'microsoft outlook'], icon: 'outlook' },
    { name: 'Microsoft Teams', aliases: ['teams', 'ms teams', 'msteams', 'microsoft teams'], icon: 'teams' },
    { name: 'Slack', aliases: ['slack'], icon: 'slack' },
    { name: 'Discord', aliases: ['discord'], icon: 'discord' },
    { name: 'Spotify', aliases: ['spotify'], icon: 'spotify' },
    { name: 'Postman', aliases: ['postman'], icon: 'postman' },
    { name: 'Zoom', aliases: ['zoom', 'zoom workplace'], icon: 'zoom' },
    { name: 'Notion', aliases: ['notion'], icon: 'notion' },
    { name: 'Figma', aliases: ['figma'], icon: 'figma' },
    { name: 'Docker Desktop', aliases: ['docker', 'docker desktop'], icon: 'docker' },
    { name: 'Telegram', aliases: ['telegram'], icon: 'telegram' },
    { name: 'OBS Studio', aliases: ['obs64', 'obs studio'], icon: 'obs' },
  ];

  function normalizeAppIdentifier(value) {
    return String(value || '')
      .toLowerCase()
      .replace(/\.exe$/i, '')
      .replace(/[._-]+/g, ' ')
      .replace(/\s+/g, ' ')
      .trim();
  }

  function getAppBrand(appName) {
    const candidates = String(appName || '')
      .split(/\s+(?:-|–|—|\|)\s+/)
      .map(normalizeAppIdentifier);
    candidates.push(normalizeAppIdentifier(appName));

    return APP_BRANDS.find((brand) =>
      brand.aliases.some((alias) => {
        const normalizedAlias = normalizeAppIdentifier(alias);
        return candidates.some((candidate) =>
          candidate === normalizedAlias ||
          candidate.startsWith(`${normalizedAlias} `) ||
          candidate.endsWith(` ${normalizedAlias}`)
        );
      })
    ) || null;
  }

  function getDisplayName(appName) {
    if (!appName) return '—';
    const brand = getAppBrand(appName);
    if (brand) return brand.name;
    return normalizeAppIdentifier(appName)
      .split(' ')
      .map((word) => word.charAt(0).toUpperCase() + word.slice(1))
      .join(' ');
  }

  function getIconPath(appName) {
    const brand = getAppBrand(appName);
    return brand ? `/app-icons/${brand.icon}.png` : null;
  }

  const appDisplay = Object.freeze({ getDisplayName, getIconPath });
  if (typeof module !== 'undefined' && module.exports) {
    module.exports = appDisplay;
  }
  if (root) {
    root.LisTrackAppDisplay = appDisplay;
  }
})(typeof window !== 'undefined' ? window : globalThis);
