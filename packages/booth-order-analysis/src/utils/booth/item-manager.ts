import * as cheerio from 'cheerio';
import { shallowRef } from 'vue';
import type { APIParsedItem, BoothItem, HTMLParsedItem, HTMLParsedVariant } from '../../types/item';
import { logger } from '../core/logger';

/**
 * 商品管理器
 * 负责管理Booth商品数据结构和图标获取
 * 符合Booth的设计：一个商品ID对应多个变体
 */
export class ItemManager {
	private static instance: ItemManager;
	private itemsMap: Map<string, APIParsedItem> = new Map();
	private htmlItemsMap: Map<string, HTMLParsedItem> = new Map(); // 新增HTML解析数据存储
	private boothItemsMap: Map<string, BoothItem> = new Map(); // 统一的BoothItem数据
	private isInitialized: boolean = false;
	// 商品数据版本号：每次商品数据重建都会递增，供 Vue computed 和统计缓存感知变化
	private dataVersion = shallowRef(0);

	private constructor() {}

	/**
	 * 获取商品数据版本号（响应式，在 computed 中读取会建立依赖）
	 */
	getDataVersion(): number {
		return this.dataVersion.value;
	}

	/**
	 * 获取单例实例
	 */
	static getInstance(): ItemManager {
		if (!ItemManager.instance) {
			ItemManager.instance = new ItemManager();
		}
		return ItemManager.instance;
	}

	/**
	 * 初始化商品数据
	 * 融合 API 和 HTML 数据加载，让它们协同工作
	 */
	async initialize(): Promise<void> {
		if (this.isInitialized) {
			return;
		}

		try {
			// 融合加载：先通过 API 获取商品列表和页数信息，再并行加载 HTML 数据
			await this.loadItemsFused();

			// 初始化统一的BoothItem数据
			this.initializeBoothItems();

			this.isInitialized = true;
		} catch (error) {
			logger.error('商品数据初始化失败:', error);
			logger.warn('商品数据初始化失败，将使用空数据继续运行');
			// 不抛出错误，而是标记为已初始化以避免重复尝试
			this.isInitialized = true;
		}
	}

	/**
	 * 融合加载 API 和 HTML 数据
	 * 先通过 API 获取商品列表和页数信息，再并行加载 HTML 数据
	 */
	private async loadItemsFused(): Promise<void> {
		try {
			let page = 1;
			let hasMorePages = true;
			let totalPages = 1;

			// 通过 API 获取商品列表和页数信息
			const MAX_PAGES = 200; // 防止接口异常时无限翻页
			while (hasMorePages && page <= MAX_PAGES) {
				const boothManageUrl = `https://manage.booth.pm/items?page=${page}`;

				const response = await fetch(boothManageUrl);

				if (!response.ok) {
					throw new Error(`HTTP ${response.status}: ${response.statusText}`);
				}

				const data = await response.json();

				if (data && data.items && Array.isArray(data.items)) {
					// 处理商品数据
					data.items.forEach((item: any) => {
						if (item.id && item.name) {
							const itemId = item.id.toString();
							const name = item.name.trim();

							// 提取图标URL - 优先使用 base_resized 图片
							let iconUrl = '';
							if (item.primary_image?.base_resized?.url) {
								iconUrl = item.primary_image.base_resized.url;
							} else if (item.primary_image?.url) {
								iconUrl = item.primary_image.url;
							}

							// 创建商品数据对象
							const itemData: APIParsedItem = {
								id: item.id,
								name: name,
								url: item.url,
								state: item.state,
								state_label: item.state_label,
								primary_image: item.primary_image,
								variants: item.variants || [],
								iconUrl: iconUrl
							};

							this.itemsMap.set(itemId, itemData);
						}
					});

					// 获取页数信息
					if (data.metadata) {
						if (data.metadata.total_pages) {
							totalPages = data.metadata.total_pages;
						}
						if (data.metadata.next_page) {
							page++;
						} else {
							hasMorePages = false;
						}
					} else {
						hasMorePages = false;
					}
				} else {
					hasMorePages = false;
				}
			}

			// 并行加载所有页面的 HTML 数据
			await this.loadAllHTMLPages(totalPages);
		} catch (error) {
			logger.error('融合数据加载失败:', error);
			throw error;
		}
	}

	/**
	 * 并行加载所有页面的 HTML 数据
	 */
	private async loadAllHTMLPages(totalPages: number): Promise<void> {
		try {
			// 并行请求所有页面的 HTML 数据
			const htmlPromises: Promise<{ content: string; page: number }>[] = [];

			for (let page = 1; page <= totalPages; page++) {
				const boothManageUrl = page === 1 ? 'https://manage.booth.pm/items' : `https://manage.booth.pm/items?page=${page}`;

				// 同源请求自动携带登录 Cookie；Accept-Encoding/User-Agent/Referer/Cookie 都是禁止手动设置的头
				const headers: Record<string, string> = {
					Accept: 'text/html,application/xhtml+xml'
				};

				const htmlPromise = fetch(boothManageUrl, {
					method: 'GET',
					headers
				}).then(async (response) => {
					if (!response.ok) {
						if (response.status === 401) {
							throw new Error(`[HTML] 第 ${page} 页认证失败 (401): 请先登录 Booth 账户`);
						} else {
							throw new Error(`[HTML] 第 ${page} 页请求失败: HTTP ${response.status}: ${response.statusText}`);
						}
					}
					const content = await response.text();
					return { content, page };
				});

				htmlPromises.push(htmlPromise);
			}

			// 等待所有页面加载完成
			const htmlResults = await Promise.allSettled(htmlPromises);

			// 处理结果
			let successCount = 0;
			let failCount = 0;

			htmlResults.forEach((result) => {
				if (result.status === 'fulfilled') {
					const { content, page } = result.value;

					// 检查响应内容类型
					if (content.includes('<html') || content.includes('<!DOCTYPE')) {
						this.parseItemsFromHTML(content, page);
						successCount++;
					} else {
						logger.warn(`第 ${page} 页响应内容不是HTML页面`);
						failCount++;
					}
				} else {
					logger.error(`HTML 页面加载失败:`, result.reason);
					failCount++;
				}
			});

		} catch (error) {
			logger.error('HTML 数据加载失败:', error);
			throw error;
		}
	}

	/**
	 * 使用cheerio解析HTML页面中的商品数据
	 */
	private parseItemsFromHTML(htmlContent: string, page: number): void {
		try {
			const $ = cheerio.load(htmlContent);

			// 从HTML元素中解析商品数据
			const itemsFromElements = this.parseItemsFromElements($);

			if (itemsFromElements.length > 0) {
				this.processItemsFromElements(itemsFromElements, page);
			} else {
				logger.warn(`第 ${page} 页未从HTML元素中找到商品数据`);
			}
		} catch (error) {
			logger.error(`解析HTML时出错 (页码: ${page}):`, error);
		}
	}

	/**
	 * 从HTML元素中解析商品数据
	 */
	private parseItemsFromElements($: cheerio.CheerioAPI): HTMLParsedItem[] {
		const items: HTMLParsedItem[] = [];

		try {
			// 获取所有商品li元素
			const itemElements = $('#items > li');

			itemElements.each((_index, itemElement) => {
				try {
					const $item = $(itemElement);

					// 使用精确的CSS选择器获取商品名称
					const itemNameElement = $item.find('.cell.item-name-with-stock .wrapper.row .cell.item-label span a');
					let itemName = itemNameElement.text().trim();

					// 检查商品名称是否为空
					if (!itemName) {
						// 尝试备用选择器
						const backupNameElement = $item.find('.cell.item-label span a');
						const backupName = backupNameElement.text().trim();
						if (!backupName) {
							return; // 跳过这个商品
						}
						itemName = backupName;
					}

					// 使用精确的CSS选择器获取商品链接
					const itemUrlElement = $item.find('.cell.item-name-with-stock .wrapper.row .cell.item-label a');
					const itemUrl = itemUrlElement.attr('href') || '';

					// 解析收藏数 - 使用正确的CSS选择器
					let favoritesElement = $item.find('.dashboard-item-footer-stats .item-stat.favs .count');
					let favoritesText = favoritesElement.text().trim();

					// 如果主要选择器没有找到，尝试备用选择器
					if (!favoritesText) {
						favoritesElement = $item.find('.dashboard-item-footer-stats div div span');
						favoritesText = favoritesElement.text().trim();
					}

					const favorites = parseInt(favoritesText) || 0;

					// 解析商品变体
					const variants: HTMLParsedVariant[] = [];
					const variantElements = $item.find('.dashboard-items-variation > li');

					variantElements.each((_variantIndex, variantElement) => {
						try {
							const $variant = $(variantElement);

							// 解析变体名称 - 变体标签元素（单变体商品的标签里只有图标，名称为空）
							// 注意：不能取第一个 div 的文本，那会把价格、库存、销量等整行文字都带进来
							const variantName = $variant.find('.dashboard-items-variation-label').first().text().trim();

							// 解析变体价格 - 使用精确的CSS选择器
							const variantPriceElement = $variant.find('.number.price');
							// 获取div下的第二个元素（纯文本）
							const priceTextNodes = variantPriceElement.contents().filter(function () {
								return this.type === 'text';
							});
							const variantPriceText = priceTextNodes.text().trim();
							const variantPrice = this.parsePrice(variantPriceText);

							const variant: HTMLParsedVariant = {
								name: variantName,
								price: variantPrice
							};

							variants.push(variant);
						} catch {
							// 忽略变体解析失败
						}
					});

					const item: HTMLParsedItem = {
						name: itemName.trim(),
						url: itemUrl,
						favorites: favorites,
						variants: variants
					};

					items.push(item);
				} catch {
					// 忽略单个商品解析失败
				}
			});
		} catch (error) {
			logger.error('从HTML元素解析商品数据失败:', error);
		}

		return items;
	}

	/**
	 * 处理从HTML元素解析的商品数据
	 */
	private processItemsFromElements(items: HTMLParsedItem[], page: number): void {
		try {
			items.forEach((item: HTMLParsedItem, itemIndex: number) => {
				// 使用索引生成ID
				const itemId = `html-item-${page}-${itemIndex}`;

				// 直接存储HTMLParsedItem格式的数据到htmlItemsMap
				this.htmlItemsMap.set(itemId, item);
			});
		} catch (error) {
			logger.error('处理HTML元素商品数据时出错:', error);
		}
	}

	/**
	 * 解析价格字符串为数字
	 */
	private parsePrice(priceText: string): number {
		// 处理 "1,000 JPY" 格式的价格
		// 移除货币符号(JPY)和空格，只保留数字和逗号
		const cleanPrice = priceText.replace(/[^\d]/g, '');
		const price = parseFloat(cleanPrice);
		return isNaN(price) ? 0 : price;
	}

	/**
	 * 初始化统一的BoothItem数据
	 * 将API解析数据和HTML解析数据合并
	 */
	private initializeBoothItems(): void {
		this.boothItemsMap.clear();

		// 创建HTML商品的可用匹配列表（深拷贝）
		const availableHtmlItems = new Map<string, HTMLParsedItem>();
		this.htmlItemsMap.forEach((htmlItem, htmlId) => {
			availableHtmlItems.set(htmlId, { ...htmlItem });
		});

		// 遍历API解析的商品数据
		this.itemsMap.forEach((apiItem, itemId) => {
			// 优先按商品ID匹配（HTML 里的商品链接形如 .../items/8978910），商品改名、重名都不影响；
			// 找不到再退回按名称匹配
			let htmlItem: HTMLParsedItem | null = null;
			let matchedHtmlKey: string | undefined;
			for (const [htmlKey, candidate] of availableHtmlItems) {
				if (candidate.url.match(/\/items\/(\d+)/)?.[1] === itemId) {
					htmlItem = candidate;
					matchedHtmlKey = htmlKey;
					break;
				}
			}
			if (!htmlItem) {
				htmlItem = this.findHTMLItemByName(apiItem.name, availableHtmlItems);
				matchedHtmlKey = htmlItem
					? Array.from(availableHtmlItems.entries()).find(([, item]) => item === htmlItem)?.[0]
					: undefined;
			}

			// 创建统一的BoothItem
			const boothItem: BoothItem = {
				id: apiItem.id,
				name: apiItem.name,
				state: apiItem.state,
				url: apiItem.url,
				iconUrl: apiItem.iconUrl,
				favorites: htmlItem?.favorites || 0,
				variants: htmlItem?.variants || []
			};

			this.boothItemsMap.set(itemId, boothItem);

			// 匹配成功后从可用列表中移除该HTML商品，避免被重复匹配
			if (matchedHtmlKey) {
				availableHtmlItems.delete(matchedHtmlKey);
			}
		});

		this.dataVersion.value++;
	}

	/**
	 * 通过商品名称查找HTML解析的商品数据
	 */
	private findHTMLItemByName(name: string, availableItems?: Map<string, HTMLParsedItem>): HTMLParsedItem | null {
		const itemsToSearch = availableItems || this.htmlItemsMap;
		for (const htmlItem of itemsToSearch.values()) {
			if (htmlItem.name === name) {
				return htmlItem;
			}
		}
		return null;
	}

	/**
	 * 根据商品ID获取商品数据
	 */
	getItem(id: string): APIParsedItem | null {
		return this.itemsMap.get(id) || null;
	}

	/**
	 * 根据商品ID获取商品图标
	 */
	getItemIcon(id: string): string {
		const item = this.getItem(id);
		if (!item) {
			return this.getDefaultIcon();
		}
		return item.iconUrl || this.getDefaultIcon();
	}

	/**
	 * 根据商品ID获取指定尺寸的图片URL
	 * @param id 商品ID
	 * @param _size 图片尺寸 ('72x72', '150x150', '300x300', '620x620', 'original')
	 */
	getItemImageUrl(id: string, _size: '72x72' | '150x150' | '300x300' | '620x620' | 'original' = '72x72'): string {
		const item = this.getItem(id);
		if (!item) {
			return this.getDefaultIcon();
		}

		// 目前我们只存储了 base_resized 图片URL
		// 如果需要其他尺寸，需要修改数据结构来存储完整的图片信息
		return item.iconUrl || this.getDefaultIcon();
	}

	/**
	 * 根据商品ID获取商品名称
	 */
	getItemName(id: string): string {
		const item = this.getItem(id);
		return item?.name || '未知商品';
	}

	/**
	 * 根据商品ID获取商品状态
	 */
	getItemState(id: string): string {
		const item = this.getItem(id);
		return item?.state || '';
	}

	/**
	 * 根据商品ID获取商品URL
	 */
	getItemUrl(id: string): string {
		const item = this.getItem(id);
		return item?.url || '';
	}

	/**
	 * 获取所有商品数据
	 */
	getAllItems(): Map<string, APIParsedItem> {
		return new Map(this.itemsMap);
	}

	/**
	 * 获取所有商品ID
	 */
	getAllItemIds(): string[] {
		return Array.from(this.itemsMap.keys());
	}

	/**
	 * 检查商品是否存在
	 */
	hasItem(id: string): boolean {
		return this.itemsMap.has(id);
	}

	/**
	 * 获取商品总数
	 */
	getItemCount(): number {
		return this.itemsMap.size;
	}

	/**
	 * 获取HTML解析的商品数据
	 */
	getHTMLItem(id: string): HTMLParsedItem | null {
		return this.htmlItemsMap.get(id) || null;
	}

	/**
	 * 获取所有HTML解析的商品数据
	 */
	getAllHTMLItems(): Map<string, HTMLParsedItem> {
		return new Map(this.htmlItemsMap);
	}

	/**
	 * 获取HTML解析的商品数量
	 */
	getHTMLItemCount(): number {
		return this.htmlItemsMap.size;
	}

	/**
	 * 清除HTML缓存数据
	 */
	clearHTMLCache(): void {
		this.htmlItemsMap.clear();
	}

	/**
	 * 获取默认图标URL
	 */
	private getDefaultIcon(): string {
		return 'data:image/svg+xml;base64,PHN2ZyB3aWR0aD0iNzIiIGhlaWdodD0iNzIiIHZpZXdCb3g9IjAgMCA3MiA3MiIgZmlsbD0ibm9uZSIgeG1sbnM9Imh0dHA6Ly93d3cudzMub3JnLzIwMDAvc3ZnIj4KPHJlY3Qgd2lkdGg9IjcyIiBoZWlnaHQ9IjcyIiByeD0iOCIgZmlsbD0iI0YzRjRGNiIvPgo8cGF0aCBkPSJNMzYgMjRDMzAuNDc3MiAyNCAyNiAyOC40NzcyIDI2IDM0QzI2IDM5LjUyMjggMzAuNDc3MiA0NCAzNiA0QzQxLjUyMjggNDQgNDYgMzkuNTIyOCA0NiAzNEM0NiAyOC40NzcyIDQxLjUyMjggMjQgMzYgMjRaIiBmaWxsPSIjNkI3MjgwIi8+CjxwYXRoIGQ9Ik0yNCA0OEg0OFY1MkgyNFY0OFoiIGZpbGw9IiM2QjcyODAiLz4KPC9zdmc+';
	}

	/**
	 * 根据商品ID获取BoothItem数据
	 */
	getBoothItem(id: string): BoothItem | null {
		return this.boothItemsMap.get(id) || null;
	}

	/**
	 * 获取所有BoothItem数据
	 */
	getAllBoothItems(): Map<string, BoothItem> {
		return new Map(this.boothItemsMap);
	}

	/**
	 * 获取所有BoothItem ID
	 */
	getAllBoothItemIds(): string[] {
		return Array.from(this.boothItemsMap.keys());
	}

	/**
	 * 检查BoothItem是否存在
	 */
	hasBoothItem(id: string): boolean {
		return this.boothItemsMap.has(id);
	}

	/**
	 * 获取BoothItem总数
	 */
	getBoothItemCount(): number {
		return this.boothItemsMap.size;
	}

	/**
	 * 清除缓存数据
	 */
	clearCache(): void {
		this.itemsMap.clear();
		this.htmlItemsMap.clear();
		this.boothItemsMap.clear();
		this.isInitialized = false;
		this.dataVersion.value++;
	}

	/**
	 * 重新加载商品数据
	 */
	async reload(): Promise<void> {
		this.clearCache();
		await this.initialize();
	}
}
