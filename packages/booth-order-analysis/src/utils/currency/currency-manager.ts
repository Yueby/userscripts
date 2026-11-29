import { GM_xmlhttpRequest } from '$';
import type { Currency } from '../../types/settings';
import { logger } from '../core/logger';

// 汇率缓存
let exchangeRates: Partial<Record<Currency, number>> = {};
let lastUpdateTime: number = 0;
let updateTime: string | null = null;
// 最近一次获取是否失败而退回了内置默认汇率（此时不视为"新鲜"缓存，下次调用会重试）
let usingDefaultRates = false;

// 汇率请求超时（毫秒）
const REQUEST_TIMEOUT = 10000;

// 汇率API接口
interface RatesResponse {
  rates: Record<string, number>;
  base: string;
  date: string;
}

/**
 * 货币管理器
 * 整合货币转换、格式化和汇率API功能
 */
export class CurrencyManager {
  /**
   * 从JPY转换到目标货币
   */
  static async convertFromJPY(jpyAmount: number, targetCurrency: Currency): Promise<number> {
    if (targetCurrency === 'JPY') {
      return jpyAmount;
    }

    const rate = await this.getExchangeRate(targetCurrency);
    if (!rate) {
      throw new Error(`无法获取 ${targetCurrency} 的汇率`);
    }

    return jpyAmount * rate;
  }

  /**
   * 同步转换（使用缓存汇率）
   */
  static convertFromJPYSync(jpyAmount: number, targetCurrency: Currency): number {
    if (targetCurrency === 'JPY') {
      return jpyAmount;
    }

    const rate = this.getExchangeRateSync(targetCurrency);
    if (!rate) {
      throw new Error(`无法获取 ${targetCurrency} 的汇率`);
    }

    return jpyAmount * rate;
  }

  /**
   * 格式化货币显示（带货币代码）
   */
  static formatCurrencyWithCode(amount: number, currencyType: Currency): string {
    const symbol = this.getCurrencySymbol(currencyType);
    // 日元、韩元没有小数；其他货币最多保留 2 位（分摊后的金额带有小数，不限制会显示成 ¥223,488.333）
    const fractionDigits = currencyType === 'JPY' || currencyType === 'KRW' ? 0 : 2;
    return `${symbol}${amount.toLocaleString(undefined, { maximumFractionDigits: fractionDigits })}`;
  }

  /**
   * 获取货币符号
   */
  static getCurrencySymbol(currency: Currency): string {
    const symbols: Record<Currency, string> = {
      JPY: '¥',
      CNY: '¥',
      USD: '$',
      EUR: '€',
      GBP: '£',
      KRW: '₩',
      HKD: 'HK$',
      TWD: 'NT$'
    };
    return symbols[currency];
  }

  /**
   * 格式化JPY显示
   */
  static formatJPY(price: number): string {
    return `¥${price.toLocaleString()}`;
  }

  /**
   * 格式化转换后的货币显示
   */
  static formatConverted(price: number, targetCurrency: Currency): string | null {
    if (targetCurrency === 'JPY') {
      return null;
    }

    try {
      const converted = this.convertFromJPYSync(price, targetCurrency);
      return this.formatCurrencyWithCode(converted, targetCurrency);
    } catch {
      return null;
    }
  }

  /**
   * 更新汇率缓存
   */
  static updateExchangeRates(rates: Partial<Record<Currency, number>>): void {
    exchangeRates = { ...exchangeRates, ...rates };
    // 默认汇率不算有效缓存：lastUpdateTime 置 0，状态显示为过期，下次调用会重新请求
    lastUpdateTime = usingDefaultRates ? 0 : Date.now();
  }

  /**
   * 获取缓存的汇率
   */
  static getExchangeRateSync(targetCurrency: Currency): number | null {
    return exchangeRates[targetCurrency] || null;
  }

  /**
   * 获取汇率（异步）
   */
  static async getExchangeRate(targetCurrency: Currency): Promise<number> {
    // 检查缓存是否有效（1小时）
    const cacheAge = Date.now() - lastUpdateTime;
    if (cacheAge < 60 * 60 * 1000 && exchangeRates[targetCurrency]) {
      return exchangeRates[targetCurrency]!;
    }

    // 从API获取最新汇率
    const rates = await this.fetchExchangeRates();
    this.updateExchangeRates(rates);
    
    return rates[targetCurrency] || 0;
  }

  /**
   * 初始化汇率
   */
  static async initializeRates(): Promise<void> {
    try {
      const rates = await this.fetchExchangeRates();
      this.updateExchangeRates(rates);
    } catch (error) {
      logger.error('初始化汇率失败:', error);
    }
  }

  /**
   * 从API获取汇率
   */
  private static async fetchExchangeRates(): Promise<Record<Currency, number>> {
    try {
      const response = await new Promise<RatesResponse>((resolve, reject) => {
        GM_xmlhttpRequest({
          method: 'GET',
          url: 'https://api.exchangerate-api.com/v4/latest/JPY',
          timeout: REQUEST_TIMEOUT,
          ontimeout: function () {
            reject(new Error('获取汇率超时'));
          },
          onload: function (response) {
            if (response.status === 200) {
              try {
                const data: RatesResponse = JSON.parse(response.responseText);
                resolve(data);
              } catch (error) {
                reject(new Error('解析汇率响应失败'));
              }
            } else {
              reject(new Error(`HTTP ${response.status}: ${response.statusText}`));
            }
          },
          onerror: function (error) {
            reject(error);
          }
        });
      });

      if (!response.rates) {
        throw new Error('无效的汇率响应');
      }

      const rates: Record<Currency, number> = {
        JPY: 1, // 基准货币
        CNY: response.rates.CNY || 0,
        USD: response.rates.USD || 0,
        EUR: response.rates.EUR || 0,
        GBP: response.rates.GBP || 0,
        KRW: response.rates.KRW || 0,
        HKD: response.rates.HKD || 0,
        TWD: response.rates.TWD || 0
      };

      updateTime = response.date;
      usingDefaultRates = false;
      return rates;
    } catch (error) {
      logger.error('获取汇率失败:', error);
      usingDefaultRates = true;

      // 已有之前获取到的汇率就继续用它，比写死的默认值更接近真实汇率
      if (exchangeRates.CNY) {
        return { JPY: 1, ...exchangeRates } as Record<Currency, number>;
      }

      // 返回默认汇率
      return {
        JPY: 1,
        CNY: 0.048,
        USD: 0.0067,
        EUR: 0.0062,
        GBP: 0.0053,
        KRW: 8.5,
        HKD: 0.052,
        TWD: 0.21
      };
    }
  }

  /**
   * 获取缓存状态
   */
  static getCacheStatus(): {
    hasCache: boolean;
    age: number;
    isValid: boolean;
    updateTime: string | null;
  } {
    const age = Date.now() - lastUpdateTime;
    const isValid = age < 60 * 60 * 1000; // 1小时有效期

    return {
      hasCache: Object.keys(exchangeRates).length > 0,
      age,
      isValid,
      updateTime
    };
  }

  /**
   * 清除缓存
   */
  static clearCache(): void {
    exchangeRates = {};
    lastUpdateTime = 0;
    updateTime = null;
  }
}

