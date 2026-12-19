// Before the first paint, so a chosen theme never flashes the other one.
try {
  const theme = localStorage.getItem('lp-theme');
  if (theme === 'light' || theme === 'dark') document.documentElement.dataset.theme = theme;
} catch {
  // Storage can be turned off: the device's own setting applies.
}
