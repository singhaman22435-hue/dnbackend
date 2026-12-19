/**
 * Shared URL validation helpers for backend route handlers.
 */
function isSafeHttpUrl(val, { allowRelative = false, allowUploadRelative = false, httpsOnly = false } = {}) {
  if (!val) return true;
  if (typeof val !== 'string') return false;
  const trimmed = val.trim();
  if (!trimmed || trimmed.length > 2000) return false;

  if (allowRelative && trimmed.startsWith('/') && !trimmed.startsWith('//')) {
    return !trimmed.includes('..');
  }
  if (allowUploadRelative && (trimmed.startsWith('/uploads/') || trimmed.startsWith('/api/media/')) && !trimmed.includes('..')) {
    return true;
  }

  try {
    const parsed = new URL(trimmed);
    if (httpsOnly) return parsed.protocol === 'https:';
    return parsed.protocol === 'https:' || parsed.protocol === 'http:';
  } catch {
    return false;
  }
}

module.exports = { isSafeHttpUrl };
