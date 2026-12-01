// Shared helper for every page. Loaded with <script src="../js/api.js"></script>
// Local dev (localhost, Live Server, or opening the file directly) talks to the backend on
// port 4000. Anywhere else (Cloudflare Pages, GitHub Pages) talks to the deployed backend.
// Render backend (see README → Seeing Your Changes Live).
const DEPLOYED_API_BASE = 'https://careconnect-api-2e7m.onrender.com/api';
const IS_LOCAL = ['localhost', '127.0.0.1', ''].includes(location.hostname);
const API_BASE = IS_LOCAL ? 'http://localhost:4000/api' : DEPLOYED_API_BASE;
const LOGIN_PAGE = 'staff-login.html'; // pages/ folder; change if the login page is renamed

async function apiFetch(path, options = {}) {
  const token = sessionStorage.getItem('token');
  const res = await fetch(API_BASE + path, {
    ...options,
    headers: {
      'Content-Type': 'application/json',
      ...(token ? { Authorization: 'Bearer ' + token } : {})
    }
  });
  const data = await res.json().catch(() => ({}));
  if (res.status === 401 && token) { // session expired, timed out from inactivity, or logged out
    const role = sessionStorage.getItem('role');
    sessionStorage.clear();
    location.href = (role === 'patient' ? 'patient-login.html' : LOGIN_PAGE) + '?expired=1';
  }
  if (!res.ok) throw Object.assign(new Error(data.error || 'Request failed'), { code: data.code, status: res.status });
  return data;
}

// Download a file (report export) with the session token. apiFetch can't,
// because it parses JSON.
async function apiDownload(path, filename) {
  const res = await fetch(API_BASE + path, { headers: { Authorization: 'Bearer ' + sessionStorage.getItem('token') } });
  if (!res.ok) {
    const data = await res.json().catch(() => ({}));
    throw new Error(data.error || 'Download failed');
  }
  const url = URL.createObjectURL(await res.blob());
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.append(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

// Same password rules as the backend (backend/src/utils/validate.js, sprint log #370-371).
const PASSWORD_HINT = 'At least 8 characters, with an uppercase letter, a number, and a symbol.';
function passwordProblem(pw) {
  if (pw.length < 8) return 'Password must be at least 8 characters.';
  if (!/[A-Z]/.test(pw)) return 'Password must include an uppercase letter.';
  if (!/[0-9]/.test(pw)) return 'Password must include a number.';
  if (!/[^A-Za-z0-9]/.test(pw)) return 'Password must include a symbol, like ! or #.';
  return null;
}

// Where each role lands after logging in. Roles without their own page yet go to profile.
const HOME_PAGE = {
  nurse: 'nurse-schedule.html',
  physician: 'nurse-schedule.html',
  physician_assistant: 'nurse-schedule.html',
  data_analyst: 'analyst-reports.html',
  receptionist: 'receptionist-checkin.html',
  process_manager: 'reminder-settings.html'
};
function homeFor(role) {
  return HOME_PAGE[role] || 'profile.html';
}

// Wire a login <form> to POST /auth/login, save the session, and redirect by role.
// `errorEl` is where to show a failed-login message.
function setupLoginForm(form, errorEl) {
  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    errorEl.hidden = true;
    const button = form.querySelector('button[type="submit"]');
    button.disabled = true;
    try {
      const data = await apiFetch('/auth/login', {
        method: 'POST',
        body: JSON.stringify({ email: form.email.value.trim(), password: form.password.value })
      });
      sessionStorage.setItem('token', data.token);
      sessionStorage.setItem('role', data.account.role);
      location.href = homeFor(data.account.role);
    } catch (err) {
      errorEl.textContent = err.message;
      errorEl.hidden = false;
      button.disabled = false;
      // Patient hasn't confirmed their email yet (sprint log #289): offer a new link.
      if (err.code === 'email_unverified') {
        const resend = document.createElement('button');
        resend.type = 'button';
        resend.className = 'cc-link ml-1';
        resend.textContent = 'Send a new link';
        resend.addEventListener('click', async () => {
          resend.disabled = true;
          try {
            const r = await apiFetch('/auth/resend-verification', { method: 'POST', body: JSON.stringify({ email: form.email.value.trim() }) });
            errorEl.textContent = r.message;
          } catch (e) { errorEl.textContent = e.message; }
        });
        errorEl.append(' ', resend);
      }
    }
  });
  // Sent here after a session ended (inactivity timeout, sprint log #295).
  if (new URLSearchParams(location.search).get('expired')) {
    errorEl.textContent = 'You were logged out after a period of inactivity. Please log in again.';
    errorEl.hidden = false;
  }
}

// Send people without the right role back to the login page.
function requireLogin(roles) {
  const role = sessionStorage.getItem('role');
  if (!sessionStorage.getItem('token') || (roles && !roles.includes(role))) {
    location.href = LOGIN_PAGE;
    return false;
  }
  return true;
}

async function logout() {
  try { await apiFetch('/auth/logout', { method: 'POST' }); } catch (e) {}
  sessionStorage.clear();
  location.href = LOGIN_PAGE;
}
