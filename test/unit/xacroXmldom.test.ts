import { strict as assert } from 'node:assert';
import test from 'node:test';
import path from 'node:path';
import { promises as fs } from 'node:fs';
import * as os from 'node:os';
import '../../src/core/io.node';
import { renderRobotDocument } from '../../src/core/xacro';

// The extension host expands xacro with xmldom (not a browser-grade DOM).
// These cover the spots where xmldom behaves differently and the vendored
// parser had to be patched.

async function render(source: string) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'urdfstudio-xmldom-'));
  const file = path.join(dir, 'robot.xacro');
  await fs.writeFile(file, source, 'utf8');
  try {
    return await renderRobotDocument(file, {}, {});
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
}

test('a text node that evaluates to a number serializes', async () => {
  const result = await render(`<?xml version="1.0"?>
<robot xmlns:xacro="http://www.ros.org/wiki/xacro" name="r">
  <xacro:property name="ratio" value="2"/>
  <link name="base"/>
  <transmission name="t"><mechanicalReduction>\${ratio * 50}</mechanicalReduction></transmission>
</robot>`);
  assert.match(result.urdf, /<mechanicalReduction>100(\.0)?<\/mechanicalReduction>/);
});

test('xacro:arg with an empty default keeps the empty value', async () => {
  const result = await render(`<?xml version="1.0"?>
<robot xmlns:xacro="http://www.ros.org/wiki/xacro" name="r">
  <xacro:arg name="prefix" default=""/>
  <link name="$(arg prefix)base"/>
</robot>`);
  assert.match(result.urdf, /<link name="base"\/>/);
});

test('malformed XML is reported with a location instead of silently parsed', async () => {
  const result = await render(`<?xml version="1.0"?>
<robot xmlns:xacro="http://www.ros.org/wiki/xacro" name="r">
  <link name="a"></joint>
</robot>`);
  const failure = result.diagnostics.find(d => d.code === 'xacro.expand');
  assert.ok(failure, `expected xacro.expand, got ${JSON.stringify(result.diagnostics)}`);
  assert.match(failure.message, /not valid XML: 3:3: mismatched or unclosed tag/);
});
