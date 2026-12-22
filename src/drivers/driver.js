/**
 * Driver 抽象接口。
 *
 * engine 统一通过 driver.perform(step) 执行交互动作；基类按 step.action
 * 分发到子类的 _<action> 受保护方法。子类需实现 open/readText/count/
 * screenshot/close 以及各 _<action> 方法；capture/currentUrl 为跨步取值与
 * 最终 URL 读取扩展点。
 */

import { DriverError } from '../errors.js';

export class Driver {
  constructor() {
    this.name = 'driver';
  }

  async open() { throw new Error(`NotImplemented: ${this.name}.open`); }
  async readText() { throw new Error(`NotImplemented: ${this.name}.readText`); }
  async count() { throw new Error(`NotImplemented: ${this.name}.count`); }
  async screenshot() { throw new Error(`NotImplemented: ${this.name}.screenshot`); }
  async capture() { throw new DriverError(`NotImplemented: ${this.name}.capture`); }
  async currentUrl() { return null; }
  async close() { /* 默认无需清理 */ }

  async perform(step) {
    const fn = this[`_${step.action}`];
    if (typeof fn !== 'function') {
      throw new Error(`Driver ${this.name} 不支持动作: ${step.action}`);
    }
    return fn.call(this, step);
  }
}
