const screens = {
  login: document.getElementById('screen-login'),
  home:  document.getElementById('screen-home'),
};

function show(name) {
  Object.values(screens).forEach(s => s.classList.remove('active'));
  screens[name].classList.add('active');
}

let username = sessionStorage.getItem('coup_username');

if (username) {
  document.getElementById('welcome-msg').textContent = `Welcome back, ${username}`;
  show('home');
}

document.getElementById('login-form').addEventListener('submit', e => {
  e.preventDefault();
  const val = document.getElementById('username-input').value.trim();
  if (!val) return;
  username = val;
  sessionStorage.setItem('coup_username', username);
  document.getElementById('welcome-msg').textContent = `Welcome, ${username}`;
  show('home');
});

// Just navigate — room creation happens on the lobby page
document.getElementById('btn-host').addEventListener('click', () => {
  window.location.href = '/lobby?mode=host';
});

const joinPanel = document.getElementById('join-panel');
document.getElementById('btn-join').addEventListener('click', () => {
  joinPanel.classList.toggle('hidden');
});

document.getElementById('room-code-input').addEventListener('input', e => {
  e.target.value = e.target.value.toUpperCase();
});

document.getElementById('btn-join-submit').addEventListener('click', () => {
  const code = document.getElementById('room-code-input').value.trim().toUpperCase();
  const errEl = document.getElementById('join-error');
  if (!code) { showErr(errEl, 'Enter a room code.'); return; }
  window.location.href = `/join/${code}`;
});

function showErr(el, msg) {
  el.textContent = msg;
  el.classList.remove('hidden');
  setTimeout(() => el.classList.add('hidden'), 4000);
}
