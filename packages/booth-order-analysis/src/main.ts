import { createApp } from 'vue';
import App from './App.vue';
import './style.css';
import { ItemManager } from './utils/booth/item-manager';
import { DataLoader } from './utils/core/data-loader';
import { logger } from './utils/core/logger';
import { CurrencyManager } from './utils/currency/currency-manager';

// 数据加载器实例
const dataLoader = DataLoader.getInstance();

// 商品管理器实例
const itemManager = ItemManager.getInstance();

// 汇率转换器实例
const currencyConverter = CurrencyManager;

// 按钮当前状态（页面重新渲染后需要按此状态恢复按钮）
let buttonLoading = false;
let buttonError: string | null = null;

// 按钮挂载位置：只依赖稳定的语义 class，不再依赖 Tailwind 的工具类
const BUTTON_TARGET_SELECTOR = '.manage-page-body .lo-grid.manage-nav-block';

// 插入按钮（已存在或目标容器还没渲染时什么都不做）
function insertButton(): void {
  const targetElement = document.querySelector(BUTTON_TARGET_SELECTOR);

  if (targetElement && !document.getElementById('booth-analysis-button')) {
    const button = document.createElement('button');
    button.id = 'booth-analysis-button';
    button.innerHTML = `
      <div class="loading-spinner" style="display: none;">
        <div class="spinner"></div>
      </div>
      <span class="button-text">订单分析</span>
    `;
    button.className = 'booth-btn booth-btn-primary booth-btn-md';
    button.style.cssText = `
      margin-left: 12px;
      position: relative;
      height: 36px;
      display: flex;
      align-items: center;
      justify-content: center;
    `;

    button.addEventListener('click', handleButtonClick);
    targetElement.appendChild(button);
    renderButtonState();
  }
}

// 等页面渲染出目标容器后再插入按钮；页面之后重新渲染把按钮移除时也会补回
function watchAndInsertButton(): void {
  insertButton();

  let scheduled = false;
  const observer = new MutationObserver(() => {
    if (scheduled || document.getElementById('booth-analysis-button')) return;
    scheduled = true;
    requestAnimationFrame(() => {
      scheduled = false;
      insertButton();
    });
  });
  observer.observe(document.body, { childList: true, subtree: true });
}

// 把 buttonLoading / buttonError 渲染到按钮上
function renderButtonState(): void {
  const button = document.getElementById('booth-analysis-button');
  if (!button) return;

  const buttonText = button.querySelector('.button-text') as HTMLElement;
  const loadingSpinner = button.querySelector('.loading-spinner') as HTMLElement;

  if (buttonLoading) {
    button.classList.add('loading');
    button.setAttribute('disabled', 'true');
    button.title = '';
    buttonText.textContent = '加载中...';
    buttonText.style.display = 'block';
    loadingSpinner.style.display = 'block';
  } else {
    button.classList.remove('loading');
    button.removeAttribute('disabled');
    // 加载失败时在按钮上提示，点击即重试
    buttonText.textContent = buttonError ? '加载失败，点击重试' : '订单分析';
    button.title = buttonError ?? '';
    buttonText.style.display = 'block';
    loadingSpinner.style.display = 'none';
  }
}

// 更新按钮状态
function updateButtonState(isLoading: boolean, error: string | null = null): void {
  buttonLoading = isLoading;
  buttonError = isLoading ? null : error;
  renderButtonState();
}

// 处理按钮点击
async function handleButtonClick(): Promise<void> {
  // 检查是否正在加载
  if (dataLoader.isCurrentlyLoading()) {
    logger.warn('正在加载数据，请稍候...');
    return;
  }

  // 检查是否有数据，如果没有则重新加载
  if (dataLoader.hasData()) {
    showVuePanel();
  } else {
    updateButtonState(true);
    await loadDataAndShowPanel();
  }
}

// 只加载数据，不显示面板
async function loadDataOnly(): Promise<void> {
  try {
    const result = await dataLoader.loadOrdersFromCSV();

    if (result.success) {
      updateButtonState(false);
    } else {
      logger.error('数据加载失败:', result.error);
      updateButtonState(false, result.error || '数据加载失败');
    }
  } catch (error) {
    logger.error('加载过程出错:', error);
    updateButtonState(false, String(error));
  }
}

// 加载数据并显示面板
async function loadDataAndShowPanel(): Promise<void> {
  try {
    const result = await dataLoader.loadOrdersFromCSV();

    if (result.success) {
      updateButtonState(false);
      showVuePanel();
    } else {
      logger.error('数据加载失败:', result.error);
      updateButtonState(false, result.error || '数据加载失败');
    }
  } catch (error) {
    logger.error('加载过程出错:', error);
    updateButtonState(false, String(error));
  }
}

// 当前挂载的 Vue 应用（关闭面板时需要卸载，否则图表等实例会一直累积）
let currentApp: ReturnType<typeof createApp> | null = null;

// 卸载 Vue 应用并移除面板
function destroyVuePanel(): void {
  currentApp?.unmount();
  currentApp = null;
  document.getElementById('booth-analysis-panel')?.remove();
  document.body.style.overflow = '';
}

// 关闭面板（先淡出）
function closeVuePanel(): void {
  const panel = document.getElementById('booth-analysis-panel');
  if (!panel) return;

  panel.style.opacity = '0';
  setTimeout(() => {
    // 淡出期间如果已重新打开了新面板，这里不能误删新的
    if (document.getElementById('booth-analysis-panel') === panel) destroyVuePanel();
  }, 300);
}

// 显示 Vue 面板
async function showVuePanel(): Promise<void> {
  destroyVuePanel();

  document.body.style.overflow = 'hidden';

  const panel = document.createElement('div');
  panel.id = 'booth-analysis-panel';
  panel.style.cssText = `
    position: fixed;
    inset: 0;
    width: 100%;
    height: 100vh;
    height: 100dvh;
    background: rgba(255, 255, 255, 0.9);
    backdrop-filter: blur(5px);
    z-index: 10000;
    display: flex;
    flex-direction: column;
    overscroll-behavior: contain;
    opacity: 0;
    transition: opacity 0.3s ease;
  `;

  const content = document.createElement('div');
  content.style.cssText = `
    flex: 1;
    min-height: 0;
    overflow-y: auto;
    overflow-x: hidden;
    -webkit-overflow-scrolling: touch;
    overscroll-behavior: contain;
  `;

  panel.appendChild(content);
  document.body.appendChild(panel);

  currentApp = createApp(App, { onClose: closeVuePanel });
  currentApp.mount(content);
  setTimeout(() => (panel.style.opacity = '1'), 10);
}

// 启动 - 由于 vite.config 中已精确匹配订单页面，这里无需再检查
(async () => {
  // 同源请求会自动携带登录 Cookie，无需手动处理 Session
  Promise.all([currencyConverter.initializeRates(), itemManager.initialize()]).catch((error) => {
    logger.warn('初始化失败，使用默认设置:', error);
  });

  // 先挂上按钮（页面未渲染完会等待），再自动加载数据
  watchAndInsertButton();

  if (!dataLoader.hasData()) {
    updateButtonState(true);
    await loadDataOnly();
  }
})();
