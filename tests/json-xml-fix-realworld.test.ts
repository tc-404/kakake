/**
 * 真实脏数据回归：用用户实际粘贴的四段内容锁定一键修正能力。
 * 期望从需求推导：修正后必须可解析，且原文里的有效内容不得丢失。
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import {
  detectKind,
  fixJson,
  fixXml,
  formatJson,
  formatXml,
} from '../src/web/pages/tools/json-xml-codec.js';

// 用户样本 1：尾随逗号 + 无引号 key + NaN
const SAMPLE1 = String.raw`{"orderId":"A-1001","customer":{"id":42,"name":"张三","tags":["vip","active",],"profile":{"email":"zhangsan@example.com","phone":null,},"preferences":{"locale":"zh-CN","notifications":true,}}, "items":[{"sku":"SKU-1","qty":2,"price":19.99},{"sku":"SKU-2","qty":1,"price":5.00,}],"total":45.98,"metadata":{user:"guest","source":"web","retry":NaN},"note":"line1\nline2"}`;

// 用户样本 2：单引号 + 缺逗号 + 空值 + Windows 路径
const SAMPLE2 = String.raw`{'id':1,'name':'测试','nested':{'a':[1,2,3,],'b':{'x':true,'y':false,}},'arr':[{'k':'v'}{'k2':'v2'}],'path':'C:\temp\new\q','empty':,}`;

// 用户样本 3：XML 标签错配（<tag>active</tags>）
const SAMPLE3 = String.raw`<root version="1.0"><order id="A-1001"><customer name=张三 email="a@b.com"><tags><tag>vip</tag><tag>active</tags></tags><items><item sku="SKU-1" qty="2"><price currency="CNY">19.99</price></item><item sku="SKU-2" qty="1"><price currency="CNY">5.00</price></items></items><metadata source="web" retry="NaN"><note>line1 & line2</note></metadata><duplicate a="1" a="2"/></order></root>`;

// 用户样本 4：XML 声明 + 命名空间 + CDATA 未闭合 + 属性无引号 + 重复属性 + 裸 <
const SAMPLE4 = String.raw`<?xml version="1.0" encoding="UTF-8"?><catalog xmlns:ns="urn:test"><ns:item id="1"><name>苹果 & 梨</name><ns:price currency=CNY>3.5</ns:price></ns:item><item id="2" id="3"><name><![CDATA[未闭合</name></item><item id="4"><name>测试</name><value>1<2</value></item></catalog><extra/>`;

test('样本1 JSON：一键修正后必须可解析，且无引号 key / NaN 都被处理', () => {
  assert.equal(detectKind(SAMPLE1), 'json');
  const fixed = fixJson(SAMPLE1);
  const result = formatJson(fixed.text);
  assert.equal(result.ok, true, `修正后仍不可解析：${result.ok ? '' : result.error.message}\n${fixed.text}`);
  if (!result.ok) return;
  const obj = JSON.parse(result.text) as Record<string, any>;
  assert.equal(obj.orderId, 'A-1001');
  assert.equal(obj.customer.name, '张三');
  assert.equal(obj.customer.tags.length, 2);
  assert.equal(obj.metadata.user, 'guest', '无引号 key 必须补上引号');
  assert.ok(obj.metadata.retry !== undefined, 'NaN 字段不得丢失');
});

test('样本2 JSON：一键修正后必须可解析，缺逗号/空值/非法转义都被处理', () => {
  assert.equal(detectKind(SAMPLE2), 'json');
  const fixed = fixJson(SAMPLE2);
  const result = formatJson(fixed.text);
  assert.equal(result.ok, true, `修正后仍不可解析：${result.ok ? '' : result.error.message}\n${fixed.text}`);
  if (!result.ok) return;
  const obj = JSON.parse(result.text) as Record<string, any>;
  assert.equal(obj.id, 1);
  assert.equal(obj.name, '测试');
  assert.equal(obj.arr.length, 2, '对象间缺逗号处必须补齐，两个元素不得合并丢失');
  assert.ok('empty' in obj, '空值字段不得丢失');
  assert.ok(typeof obj.path === 'string' && obj.path.includes('temp'), '路径内容不得丢失');
});

test('样本3 XML：修正错配标签不得吞掉 <tag>active 之后的内容', () => {
  assert.equal(detectKind(SAMPLE3), 'xml');
  const fixed = fixXml(SAMPLE3);
  const result = formatXml(fixed.text);
  assert.equal(result.ok, true, `修正后仍不可解析：${result.ok ? '' : result.error.message}\n${fixed.text}`);
  if (!result.ok) return;
  for (const needle of ['张三', 'vip', 'active', '19.99', '5.00', 'metadata', 'retry="NaN"', 'line1 &amp; line2']) {
    assert.ok(result.text.includes(needle), `内容丢失：${needle}`);
  }
});

test('样本4 XML：修正未闭合 CDATA 不得吞掉后半段内容', () => {
  assert.equal(detectKind(SAMPLE4), 'xml');
  const fixed = fixXml(SAMPLE4);
  const result = formatXml(fixed.text);
  assert.equal(result.ok, true, `修正后仍不可解析：${result.ok ? '' : result.error.message}\n${fixed.text}`);
  if (!result.ok) return;
  for (const needle of ['苹果', '3.5', '未闭合', '测试', 'catalog']) {
    assert.ok(result.text.includes(needle), `内容丢失：${needle}`);
  }
});
