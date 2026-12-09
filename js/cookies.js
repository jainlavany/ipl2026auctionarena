// =========================================================
// Minimal Cookie Helper (Temporary Room & Session Rejoin Only)
// Stores ONLY: ipl_last_room and ipl_client_<ROOM_CODE>
// =========================================================

export function setCookie(name, value, hours = 12) {
  try {
    const maxAge = Math.max(60, Math.floor(hours * 3600));
    const secure = window.location?.protocol === 'https:' ? '; Secure' : '';
    document.cookie = `${encodeURIComponent(name)}=${encodeURIComponent(String(value))}; Max-Age=${maxAge}; Path=/; SameSite=Lax${secure}`;
  } catch (_) {}
}

export function getCookie(name) {
  try {
    const prefix = `${encodeURIComponent(name)}=`;
    const parts = (document.cookie || '').split(';');
    for (const part of parts) {
      const trimmed = part.trim();
      if (trimmed.startsWith(prefix)) {
        return decodeURIComponent(trimmed.slice(prefix.length));
      }
    }
  } catch (_) {}
  return '';
}

export function deleteCookie(name) {
  try {
    const secure = window.location?.protocol === 'https:' ? '; Secure' : '';
    document.cookie = `${encodeURIComponent(name)}=; Max-Age=0; Path=/; SameSite=Lax${secure}`;
  } catch (_) {}
}
