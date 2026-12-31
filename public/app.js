const byId = id => document.getElementById(id);
const account = byId('account');
const form = byId('account-form');
const input = byId('message');
const messages = byId('messages');
const formatMoney = amount => new Intl.NumberFormat('en-IN', { style: 'currency', currency: 'INR', maximumFractionDigits: 0 }).format(amount);
const labels = { search_restaurants: 'Search nearby', get_menu: 'Read menu', add_to_cart: 'Update cart',
  view_cart: 'Read cart', preview_order: 'Preview checkout', place_order: 'Place order',
  track_order: 'Track order', cancel_order: 'Cancel order' };
const stages = ['PLACED', 'ACCEPTED', 'PREPARING', 'OUT_FOR_DELIVERY', 'DELIVERED'];
let token = localStorage.getItem('twiggy-token');
let mode = 'demo';
let pending = '';
let profile;
let activeOrder;
let orderStream;
let voiceReplies = false;
let listening = false;
let activeRecognition;
const Recognition = globalThis.SpeechRecognition ?? globalThis.webkitSpeechRecognition;
const mic = byId('mic');
if (Recognition) mic.hidden = false;

function speak(text) {
  if (!voiceReplies || !('speechSynthesis' in globalThis)) return;
  speechSynthesis.cancel();
  const utterance = new SpeechSynthesisUtterance(text);
  utterance.lang = 'en-IN';
  speechSynthesis.speak(utterance);
}

function listen() {
  if (!Recognition) return;
  if (listening) {
    activeRecognition?.stop();
    return;
  }
  const recognition = new Recognition();
  activeRecognition = recognition;
  recognition.lang = 'en-IN';
  recognition.interimResults = false;
  recognition.maxAlternatives = 1;
  const originalPlaceholder = input.placeholder;
  recognition.onstart = () => {
    listening = true;
    mic.setAttribute('aria-pressed', 'true');
    input.placeholder = 'Listening…';
  };
  recognition.onresult = event => {
    const transcript = event.results[0]?.[0]?.transcript?.trim();
    if (transcript) {
      voiceReplies = true;
      input.value = transcript;
      void send(transcript);
    }
  };
  recognition.onerror = event => {
    if (event.error === 'not-allowed') turn('Microphone access was blocked. You can still type your order.', 'genie');
  };
  recognition.onend = () => {
    listening = false;
    mic.setAttribute('aria-pressed', 'false');
    input.placeholder = originalPlaceholder;
  };
  try {
    recognition.start();
  } catch {
    listening = false;
    mic.setAttribute('aria-pressed', 'false');
  }
}
mic.addEventListener('click', listen);

async function request(path, options = {}) {
  const headers = { ...options.headers };
  if (token) headers.Authorization = `Bearer ${token}`;
  if (options.body) headers['Content-Type'] = 'application/json';
  const response = await fetch(path, { ...options, headers });
  if (!response.ok) {
    const payload = await response.json().catch(() => ({}));
    throw Object.assign(new Error(payload.error ?? 'The server could not complete the request.'), { status: response.status });
  }
  return response;
}

function element(tag, text, className) {
  const node = document.createElement(tag);
  if (text) node.textContent = text;
  if (className) node.className = className;
  return node;
}

function scroll() {
  const panel = byId('scroll');
  panel.scrollTop = panel.scrollHeight;
}

function turn(text, role) {
  byId('welcome').hidden = true;
  const node = element('div', text, `turn ${role}`);
  messages.append(node);
  scroll();
  return node;
}

function renderCart(cart = { items: [], total: 0 }) {
  const count = cart.items.reduce((total, item) => total + item.quantity, 0);
  byId('count').textContent = `${count} ${count === 1 ? 'item' : 'items'}`;
  byId('total').textContent = formatMoney(cart.total);
  byId('eta').textContent = count ? `Estimated delivery in ${cart.eta} min` : '';
  const items = byId('items');
  items.replaceChildren();
  if (!count) items.append(element('p', 'Your cart is empty.', 'muted'));
  for (const { dish, quantity } of cart.items) {
    const line = element('div', '', 'line-item');
    line.append(element('span', `${quantity} × ${dish.name}`), element('strong', formatMoney(dish.price * quantity)));
    items.append(line);
  }
  if (!count) byId('confirm').hidden = true;
}

function offerConfirmation(kind, confirmationId) {
  const button = byId('confirm');
  button.hidden = !confirmationId || !['preview', 'second_confirmation'].includes(kind);
  button.onclick = button.hidden ? null : () => void send('yes', { kind, confirmationId });
  button.textContent = kind === 'second_confirmation' ? 'Confirm order over ₹2,000' : 'Confirm order';
}

async function readEvents(response, visit) {
  const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
  let buffer = '';
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) return;
      buffer += value;
      let boundary;
      while ((boundary = buffer.indexOf('\n\n')) !== -1) {
        const line = buffer.slice(0, boundary);
        buffer = buffer.slice(boundary + 2);
        if (line.startsWith('data: ')) visit(JSON.parse(line.slice(6)));
      }
    }
  } finally {
    await reader.cancel().catch(() => {});
  }
}

function renderOrder(order) {
  const tracking = byId('tracking');
  tracking.hidden = false;
  const list = tracking.querySelector('ol');
  const current = order.status === 'CANCELLED' ? ['CANCELLED'] : stages;
  list.replaceChildren(...current.map(stage => {
    const words = stage.toLowerCase().replaceAll('_', ' ');
    const item = element('li', words[0].toUpperCase() + words.slice(1));
    if (stage === order.status) item.setAttribute('aria-current', 'step');
    return item;
  }));
}

async function track(order) {
  orderStream?.abort();
  activeOrder = order;
  renderOrder(order);
  if (['DELIVERED', 'CANCELLED'].includes(order.status)) return;
  orderStream = new AbortController();
  try {
    const response = await request(`/api/order-events/${order.orderId}`, { signal: orderStream.signal });
    await readEvents(response, event => {
      if (event.type !== 'order' || activeOrder.orderId !== event.order.orderId || activeOrder.status === event.order.status) return;
      activeOrder = event.order;
      renderOrder(activeOrder);
      turn(`Order update: ${activeOrder.status.toLowerCase().replaceAll('_', ' ')}.`, 'genie');
    });
  } catch (error) {
    if (error.name !== 'AbortError') turn('Live tracking paused. Ask Genie to track your order.', 'genie');
  }
}

function renderChatActions(reply, { kind, canReviewSubstitute, canChangeBudget, canBrowseMore, budgetPrompt, confirmationId, choices, choiceTurnId }) {
  messages.querySelector('.chat-actions')?.remove();
  const actions = element('div', '', 'chat-actions');
  function add(label, handler, primary = false) {
    const button = element('button', label, primary ? 'primary' : undefined);
    button.type = 'button';
    button.addEventListener('click', handler);
    actions.append(button);
  }
  if (canReviewSubstitute) add('Review substitute', () => void send('Review substitute'), true);
  if (choiceTurnId && choices?.length) {
    const menu = element('ul', '', 'dish-choices');
    for (const { dishId, name, total } of choices) {
      const row = element('li');
      const details = element('span');
      details.append(element('strong', name), element('span', formatMoney(total)));
      const button = element('button', 'Choose');
      button.type = 'button';
      button.setAttribute('aria-label', `Choose ${name} for ${formatMoney(total)}`);
      button.addEventListener('click', () => void send(name, undefined, { dishId, turnId: choiceTurnId }));
      row.append(details, button);
      menu.append(row);
    }
    actions.append(menu);
  }
  if (canBrowseMore) add('More dishes', () => void send('More dishes'));
  if (confirmationId && ['preview', 'second_confirmation'].includes(kind)) {
    add(kind === 'preview' ? 'Confirm order' : 'Confirm order over ₹2,000',
      () => void send('yes', { kind, confirmationId }), true);
  }
  if (budgetPrompt) add('Suggest something spicy', () => void send('Something spicy'));
  if (canChangeBudget || budgetPrompt) add(canChangeBudget ? 'Change budget' : 'Set a budget', () => {
    input.value = 'Budget ';
    input.focus();
  });
  if (actions.childElementCount) reply.append(actions);
}

async function send(message, approval, selection) {
  if (!message || byId('send').disabled) return;
  if (!token) {
    pending = message;
    openAccount('demo');
    return;
  }
  byId('send').disabled = true;
  byId('confirm').disabled = true;
  messages.querySelector('.chat-actions')?.remove();
  input.value = '';
  turn(message, 'user');
  const reply = turn('', 'genie');
  const trace = element('div', '', 'trace');
  const body = element('span', 'Genie is working on your request. You can type your next message while you wait.');
  reply.append(trace, body);
  let streaming = false;
  try {
    const response = await request('/api/chat', { method: 'POST', body: JSON.stringify({ message, approval, selection }) });
    await readEvents(response, event => {
      if (event.type === 'tool') trace.append(element('span', (event.ok ? '' : '↺ ') + (event.label ?? labels[event.name] ?? event.name)));
      if (event.type === 'delta') {
        if (!streaming) body.textContent = '';
        streaming = true;
        body.textContent += event.text;
      }
      if (event.type === 'error') throw new Error(event.message);
      if (event.type === 'done') {
        renderCart(event.cart);
        offerConfirmation(event.kind, event.confirmationId);
        renderChatActions(reply, event);
        if (event.order) void track(event.order);
        speak(event.reply);
      }
      scroll();
    });
  } catch (error) {
    if (error.status === 401) {
      signOut();
      pending = '';
      input.value = message;
      openAccount('demo');
      byId('account-error').textContent = 'Your session expired. Start a demo or log in, then send your saved message.';
    } else {
      body.textContent = error.message;
      if (error.status === 409) {
        if (approval) {
          offerConfirmation();
          renderChatActions(reply, {});
          input.value ||= 'Review cart';
        } else if (selection) {
          input.value ||= 'Show local dishes';
        } else {
          input.value ||= message;
        }
      }
    }
  } finally {
    byId('send').disabled = false;
    byId('confirm').disabled = false;
    input.focus();
  }
}

function setMode(nextMode) {
  mode = nextMode;
  const signedIn = mode === 'profile';
  byId('modes').hidden = signedIn;
  byId('credentials').hidden = !['signup', 'login'].includes(mode);
  form.elements.email.required = !byId('credentials').hidden;
  form.elements.password.required = !byId('credentials').hidden;
  byId('fields').hidden = mode === 'login';
  byId('signout').hidden = !signedIn;
  byId('account-title').textContent = { profile: 'Delivery profile', demo: 'Try Genie', login: 'Log in', signup: 'Create an account' }[mode];
  byId('save-account').textContent = { profile: 'Save profile', demo: 'Start chatting', login: 'Log in', signup: 'Create account' }[mode];
  for (const button of byId('modes').children) button.setAttribute('aria-pressed', button.dataset.mode === mode);
  byId('account-error').textContent = '';
}

function openAccount(nextMode) {
  setMode(nextMode);
  if (nextMode === 'profile' && profile) {
    for (const key of ['city', 'diet', 'budget']) form.elements[key].value = profile[key];
    form.elements.allergens.value = profile.allergens.join(', ');
    const specificAddress = profile.address && profile.address.label !== `${profile.city} city center`;
    form.elements.address.value = specificAddress ? profile.address.label : '';
    form.elements.lat.value = specificAddress ? profile.address.lat : '';
    form.elements.lng.value = specificAddress ? profile.address.lng : '';
  }
  if (!account.open) account.showModal();
}

async function loadAccount() {
  const responses = await Promise.all(['/api/profile', '/api/cart', '/api/chat'].map(path => request(path).then(res => res.json())));
  [profile] = responses;
  const [, cart, history] = responses;
  byId('where').textContent = profile.city;
  byId('profile').textContent = 'Profile';
  messages.replaceChildren();
  byId('welcome').hidden = false;
  const latest = history.messages.at(-1);
  for (const entry of history.messages) {
    turn(entry.message, 'user');
    const reply = turn(entry.reply, 'genie');
    if (entry === latest) renderChatActions(reply, cart.items.length ? entry : { ...entry, kind: undefined });
  }
  renderCart(cart);
  offerConfirmation(cart.items.length ? latest?.kind : undefined, latest?.confirmationId);
}

function signOut() {
  localStorage.removeItem('twiggy-token');
  token = null;
  profile = null;
  orderStream?.abort();
  activeRecognition?.stop();
  globalThis.speechSynthesis?.cancel();
  byId('where').textContent = '';
  byId('profile').textContent = 'Sign in';
  byId('tracking').hidden = true;
  messages.replaceChildren();
  byId('welcome').hidden = false;
  renderCart();
  account.close();
}

form.addEventListener('submit', async event => {
  event.preventDefault();
  const values = Object.fromEntries(new FormData(form));
  const details = { city: values.city, diet: values.diet, budget: Number(values.budget),
    allergens: values.allergens.split(',').map(value => value.trim()).filter(Boolean) };
  if (mode !== 'login' && (values.address || values.lat || values.lng)) {
    if (!values.address || !values.lat || !values.lng) {
      byId('account-error').textContent = 'Enter an address, latitude, and longitude together.';
      return;
    }
    details.address = { label: values.address, lat: Number(values.lat), lng: Number(values.lng) };
  }
  const config = {
    demo: ['/api/eval/token', 'POST', details], signup: ['/api/signup', 'POST', { email: values.email, password: values.password, profile: details }],
    login: ['/api/login', 'POST', { email: values.email, password: values.password }], profile: ['/api/profile', 'PUT', details],
  };
  const [url, method, data] = config[mode];
  byId('save-account').disabled = true;
  try {
    const result = await (await request(url, { method, body: JSON.stringify(data) })).json();
    if (result.token) {
      token = result.token;
      localStorage.setItem('twiggy-token', token);
    }
    await loadAccount();
    account.close();
    const next = pending;
    pending = '';
    if (next) void send(next);
  } catch (error) {
    byId('account-error').textContent = error.message;
  } finally {
    byId('save-account').disabled = false;
  }
});

byId('composer').addEventListener('submit', event => { event.preventDefault(); void send(input.value.trim()); });
byId('profile').addEventListener('click', () => openAccount(token ? 'profile' : 'demo'));
byId('close-account').addEventListener('click', () => { pending = ''; account.close(); });
byId('signout').addEventListener('click', signOut);
for (const button of byId('modes').children) button.addEventListener('click', () => setMode(button.dataset.mode));
for (const button of document.querySelectorAll('.prompts button')) button.addEventListener('click', () => void send(button.textContent));
if (token) loadAccount().catch(error => {
  if (error.status === 401) signOut();
});
