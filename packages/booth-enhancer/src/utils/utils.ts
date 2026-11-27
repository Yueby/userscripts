import { Config } from './config';

export class Utils {
    // 节流函数：每次调用返回独立的节流闭包
    // （以前用 func.toString() 做缓存 key，导致不同商品的回调共用同一个闭包）
    static throttle<T extends (...args: any[]) => void>(func: T, limit: number): T {
        let inThrottle = false;
        return function (this: any, ...args: any[]) {
            if (!inThrottle) {
                func.apply(this, args);
                inThrottle = true;
                setTimeout(() => inThrottle = false, limit);
            }
        } as T;
    }

    // 等待指定时间
    static sleep(ms: number): Promise<void> {
        return new Promise(resolve => setTimeout(resolve, ms));
    }

    // 等待DOM加载完成
    static async waitForDOMReady() {
        if (document.readyState === 'loading') {
            await new Promise(resolve => document.addEventListener('DOMContentLoaded', resolve));
        }
    }

    // 优化的按钮状态更新
    static updateButtonState(button: HTMLElement, success = true, originalHtml: string) {
        if (!button) return;

        const newHtml = success ?
            '<i class="icon-check"></i><span class="cmd-label">已完成</span>' :
            originalHtml;

        button.innerHTML = newHtml;
        button.classList.toggle('calm', !success);
        button.classList.toggle('primary', success);

        if (success) {
            setTimeout(() => {
                button.innerHTML = originalHtml;
                button.classList.add('calm');
                button.classList.remove('primary');
            }, Config.animationDelay);
        }
    }
}

let _nextStableKeyId = 0;
const _stableKeyMap = new WeakMap<object, number>();

export function getStableKey(item: object): number {
    if (!_stableKeyMap.has(item)) {
        _stableKeyMap.set(item, _nextStableKeyId++);
    }
    return _stableKeyMap.get(item)!;
}