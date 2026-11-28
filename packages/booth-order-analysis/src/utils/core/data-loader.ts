import { shallowRef } from 'vue';
import type { Order } from '../../types/order';
import { OrderManager } from '../booth/order-manager';
import { CSVParser } from './csv-parser';
import { logger } from './logger';

// 数据加载器
export class DataLoader {
	private static instance: DataLoader;
	// 用 shallowRef 保存，让 Vue computed 在刷新数据后能自动重新计算
	private ordersRef = shallowRef<Order[]>([]);
	private isLoading = false;
	private lastLoadTime: Date | null = null;

	private constructor() {}

	static getInstance(): DataLoader {
		if (!DataLoader.instance) {
			DataLoader.instance = new DataLoader();
		}
		return DataLoader.instance;
	}

	// 获取订单数据
	getOrders(): Order[] {
		return this.ordersRef.value;
	}

	// 检查是否有数据
	hasData(): boolean {
		return this.ordersRef.value.length > 0;
	}

	// 检查是否正在加载
	isCurrentlyLoading(): boolean {
		return this.isLoading;
	}

	// 获取最后加载时间
	getLastLoadTime(): Date | null {
		return this.lastLoadTime;
	}

	// 通过下载流加载CSV数据
	async loadOrdersFromCSV(): Promise<{ success: boolean; data?: Order[]; error?: string }> {
		if (this.isLoading) {
			return { success: false, error: '正在加载中，请稍候...' };
		}

		this.isLoading = true;

		try {
			// 使用 GM_xmlhttpRequest 下载CSV文件
			const csvData = await this.downloadCSV();

			if (!csvData.success) {
				this.isLoading = false;
				return { success: false, error: csvData.error };
			}

			// 解析CSV数据
			const parseResult = CSVParser.parse(csvData.data || '');

			if (parseResult.success && parseResult.data) {
				this.lastLoadTime = new Date();
				// 先预处理变体数据，再替换订单，保证界面拿到新订单时缓存已就绪
				this.preprocessAllItemVariants(parseResult.data);
				this.ordersRef.value = parseResult.data;

				this.isLoading = false;
				return { success: true, data: parseResult.data };
			} else {
				this.isLoading = false;
				return { success: false, error: parseResult.error || '解析CSV数据失败' };
			}
		} catch (error) {
			this.isLoading = false;
			return { success: false, error: `加载失败: ${error}` };
		}
	}

	// 改进：下载 CSV 文件，自动添加 Session
	private async downloadCSV(): Promise<{ success: boolean; data?: string; error?: string }> {
		try {
			// 同源请求，浏览器自动携带登录 Cookie（Cookie 是禁止手动设置的请求头）
			const response = await fetch('https://manage.booth.pm/orders/csv', {
				method: 'GET',
				headers: { Accept: 'text/csv,application/csv,text/plain' },
				credentials: 'same-origin'
			});

			if (response.status === 401) {
				return { success: false, error: '认证失败 (401): 请先登录 Booth 账户' };
			}

			if (!response.ok) {
				return {
					success: false,
					error: `下载失败: HTTP ${response.status} - ${response.statusText}`
				};
			}

			const csvData = await response.text();
			return { success: true, data: csvData };
		} catch (error: any) {
			let errorMessage = '网络错误';

			if (error.status === 401) {
				errorMessage = '认证失败: 请先登录 Booth 账户';
			} else if (error.status === 403) {
				errorMessage = '访问被拒绝: 可能没有权限访问此页面';
			} else if (error.status === 404) {
				errorMessage = '页面不存在: 请检查 URL 是否正确';
			}

			return {
				success: false,
				error: `${errorMessage}: ${JSON.stringify(error)}`
			};
		}
	}

	// 清除数据
	clearData(): void {
		this.ordersRef.value = [];
		this.lastLoadTime = null;
	}

	// 获取数据统计信息
	getDataStats(): { totalOrders: number; lastLoadTime: string | null } {
		return {
			totalOrders: this.ordersRef.value.length,
			lastLoadTime: this.lastLoadTime ? this.lastLoadTime.toISOString() : null
		};
	}

	// 预处理所有商品的变体数据
	private preprocessAllItemVariants(orders: Order[]): void {
		try {
			const orderManager = OrderManager.getInstance();
			orderManager.preprocessAllItemVariants(orders);
		} catch (error) {
			logger.warn('预处理商品变体数据失败:', error);
		}
	}
}
