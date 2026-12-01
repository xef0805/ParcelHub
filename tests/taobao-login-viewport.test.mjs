import { readFile } from 'node:fs/promises';
import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';

const swift = await readFile(new URL('../ios/ParcelHub/ContentView.swift', import.meta.url), 'utf8');
const script = swift.match(/private static let loginViewportProbe = """\s*([\s\S]+?)\s*"""/)?.[1];
assert.ok(script, 'Native login viewport probe is missing');

function check({ top = 80, offsetTop = 0, height = 240, width = 320, hostname = 'login.m.taobao.com', present = true, focused = true, reveal = true, iframe = false } = {}) {
  const calls = [];
  const field = {
    tagName: iframe ? 'IFRAME' : 'INPUT',
    matches: () => !iframe,
    get value() { throw new Error('The probe must never read the login field value'); },
    getBoundingClientRect() { return { left: 20, right: 220, top, bottom: top + 35, width: 200, height: 35 }; },
    scrollIntoView(options) { calls.push(options.block); }
  };
  const result = vm.runInNewContext(`(${script})(reveal)`, {
    location: { hostname },
    window: { visualViewport: { width, height, offsetTop, offsetLeft: 0 } },
    document: {
      get activeElement() { return focused && (present || iframe) ? field : null; },
      querySelectorAll(selector) {
        assert.ok(selector.includes('#login input') && selector.includes('#mini-login-body input'));
        return present ? [field] : [];
      }
    },
    getComputedStyle: () => ({ visibility: 'visible' }),
    reveal
  });
  return { result, calls };
}

test('only scrolls when the login field is outside the visible viewport', () => {
  assert.deepEqual(check(), { result: 'in_view', calls: [] });
  assert.deepEqual(check({ offsetTop: 400 }), { result: 'out_of_view', calls: ['center'] });
  assert.deepEqual(check({ offsetTop: 400, reveal: false }), { result: 'out_of_view', calls: [] });
});

test('can reveal the form when keyboard dismissal removed field focus', () => {
  assert.deepEqual(check({ top: -80, focused: false }), { result: 'out_of_view', calls: ['center'] });
});

test('can recover an embedded login frame without inspecting its fields', () => {
  const page = { hostname: 'pages-fast.m.taobao.com', iframe: true, present: false };
  assert.deepEqual(check(page), { result: 'frame_in_view', calls: [] });
  assert.deepEqual(check({ ...page, offsetTop: 400 }), { result: 'frame_out_of_view', calls: ['center'] });
});

test('blank document and missing viewport are distinct from offscreen fields', () => {
  assert.deepEqual(check({ present: false }), { result: 'no_form', calls: [] });
  assert.deepEqual(check({ height: 0 }), { result: 'no_viewport', calls: [] });
  assert.deepEqual(check({ hostname: 'login.m.taobao.com.example.org' }), { result: 'other_page', calls: [] });
});
