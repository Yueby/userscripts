<script setup lang="ts">
import { computed, onMounted, ref } from 'vue';
import { CURRENCY_OPTIONS, TIMEZONE_OPTIONS, type UserSettings } from '../../types/settings';
import { DataAnalyzer } from '../../utils/analysis/data-analyzer';
import { getFeeDescription } from '../../utils/booth/booth-fee-calculator';
import { CurrencyManager } from '../../utils/currency/currency-manager';
import { SettingsManager } from '../../utils/settings/settings-manager';
import Dropdown from '../common/Dropdown/index.vue';
import Modal from '../common/Modal/index.vue';

interface Props {
  visible: boolean;
}

interface Emits {
  (e: 'close'): void;
  (e: 'settings-changed', settings: UserSettings): void;
}

const props = defineProps<Props>();
const emit = defineEmits<Emits>();

const settings = ref<UserSettings>({
  timezone: 'Asia/Shanghai',
  displayName: '中国标准时间',
  targetCurrency: 'CNY',
  privacyMode: false,
  mondayAsFirstDay: true,
  defaultTimeFilter: 'thisWeek'
});

const isSaving = ref(false);

// 加载设置
const loadSettings = () => {
  settings.value = SettingsManager.getSettings();
};

// 保存设置
const saveSettings = async () => {
  isSaving.value = true;

  try {
    SettingsManager.saveSettings(settings.value);
    emit('settings-changed', settings.value);

    // 显示成功提示
    setTimeout(() => {
      isSaving.value = false;
    }, 1000);
  } catch (error) {
    console.error('保存设置失败:', error);
    isSaving.value = false;
  }
};

// 重置设置
const resetSettings = () => {
  SettingsManager.resetSettings();
  loadSettings();
  emit('settings-changed', settings.value);
};

// 时区选择变化
const onTimezoneChange = (value: string | number) => {
  const selectedOption = TIMEZONE_OPTIONS.find(option => option.value === value);

  if (selectedOption) {
    settings.value.timezone = selectedOption.value;
    settings.value.displayName = selectedOption.label.split(' ')[0];
  }

  // 实时触发设置变化事件
  emit('settings-changed', settings.value);
};

// 默认时间筛选的可选项（自定义范围没有固定值，不能作为默认）
const timeFilterOptions = DataAnalyzer.getAvailablePeriods()
  .filter(period => period.value !== 'custom')
  .map(period => ({ value: period.value, label: period.label }));

// 获取汇率显示信息
const getExchangeRateDisplay = computed(() => {
  const selectedCurrency = settings.value.targetCurrency;
  if (selectedCurrency === 'JPY') {
    return '¥1.0000';
  }

  const rate = CurrencyManager.getExchangeRateSync(selectedCurrency);
  const symbol = CURRENCY_OPTIONS.find(option => option.value === selectedCurrency)?.symbol || '';
  return `${symbol}${rate?.toFixed(4) || '0.0000'}`;
});

// 获取汇率更新时间
const getExchangeRateUpdateTime = computed(() => {
  const cacheStatus = CurrencyManager.getCacheStatus();
  if (cacheStatus.updateTime) {
    return `更新时间: ${cacheStatus.updateTime}`;
  }
  return '实时更新';
});

// 处理隐私模式变化
const handlePrivacyModeChange = () => {
  // 实时触发设置变化事件
  emit('settings-changed', settings.value);
};

// 处理货币变化
const handleCurrencyChange = () => {
  // 实时触发设置变化事件
  emit('settings-changed', settings.value);
};

// 处理周一作为第一天变化
const handleMondayAsFirstDayChange = () => {
  // 实时触发设置变化事件
  emit('settings-changed', settings.value);
};

// 处理默认时间筛选变化
const handleDefaultTimeFilterChange = () => {
  // 实时触发设置变化事件
  emit('settings-changed', settings.value);
};

// 关闭设置页面
const closeSettings = () => {
  emit('close');
};

onMounted(() => {
  loadSettings();
});
</script>

<template>
  <Modal :visible="visible" title="设置" size="medium" @close="closeSettings">
    <div class="settings-content">
      <div class="setting-section">
        <h3>时区设置</h3>
        <p class="setting-description">
          选择您的时区，系统会将Booth的JST时间转换为您的本地时间显示。
        </p>

        <div class="setting-item">
          <label for="timezone-select">时区：</label>
          <div class="setting-control">
            <Dropdown id="timezone-select" v-model="settings.timezone" :options="TIMEZONE_OPTIONS"
              @change="onTimezoneChange" />
          </div>
        </div>

        <div class="current-time">
          <span>当前时间：{{ new Date().toLocaleString('zh-CN', { timeZone: settings.timezone }) }}</span>
        </div>
      </div>

      <div class="setting-section">
        <h3>货币设置</h3>
        <p class="setting-description">
          选择目标货币，系统会将日元金额转换为您选择的货币显示。
        </p>

        <div class="setting-item">
          <label for="currency-select">目标货币：</label>
          <div class="setting-control">
            <Dropdown id="currency-select" v-model="settings.targetCurrency" :options="CURRENCY_OPTIONS"
              @change="handleCurrencyChange" />
          </div>
        </div>

        <div class="exchange-rate-info">
          <span>当前汇率：1 JPY = {{ getExchangeRateDisplay }}</span>
          <span class="update-time">{{ getExchangeRateUpdateTime }}</span>
        </div>
      </div>

      <div class="setting-section">
        <h3>手续费说明</h3>
        <p class="setting-description">
          Booth平台手续费计算公式：{{ getFeeDescription() }}
        </p>
        <div class="fee-info">
          <p>系统将根据订单日期自动选择适用的费率计算手续费和净收入。</p>
          <p>计算公式：手续费 = ⌈订单金额 × 5.6%⌉ + 固定金额</p>
          <p>改定前（2025-10-28之前）：固定金额 ¥22</p>
          <p>改定后（2025-10-28之后）：固定金额 ¥45</p>
        </div>
      </div>

      <div class="setting-section">
        <h3>隐私设置</h3>
        <p class="setting-description">
          开启隐私模式后，所有敏感信息（订单数量、订单编号、金额）将显示为 "*"。
        </p>

        <div class="setting-item">
          <label class="booth-toggle">
            <input type="checkbox" v-model="settings.privacyMode" @change="handlePrivacyModeChange" />
            <span class="toggle-slider"></span>
            <span class="toggle-label">隐私模式</span>
          </label>
        </div>
      </div>

      <div class="setting-section">
        <h3>时间设置</h3>
        <p class="setting-description">
          选择一周的第一天，影响"本周"和"上周"的时间范围计算。
        </p>

        <div class="setting-item">
          <label class="booth-toggle">
            <input type="checkbox" v-model="settings.mondayAsFirstDay" @change="handleMondayAsFirstDayChange" />
            <span class="toggle-slider"></span>
            <span class="toggle-label">以周一起始</span>
          </label>
        </div>

        <div class="setting-item">
          <label for="default-time-filter">默认时间筛选：</label>
          <div class="setting-control">
            <Dropdown id="default-time-filter" v-model="settings.defaultTimeFilter" :options="timeFilterOptions"
              @change="handleDefaultTimeFilterChange" />
          </div>
        </div>

        <p class="setting-description">
          设置打开页面时默认显示的时间筛选选项。
        </p>
      </div>

      <div class="setting-section">
        <h3>数据管理</h3>
        <div class="setting-actions">
          <button @click="saveSettings" :disabled="isSaving" class="booth-btn booth-btn-success booth-btn-md">
            {{ isSaving ? '保存中...' : '保存设置' }}
          </button>
          <button @click="resetSettings" class="booth-btn booth-btn-secondary booth-btn-md">重置为默认</button>
        </div>
      </div>
    </div>
  </Modal>
</template>

<style scoped>
.settings-content {
  padding: 24px;
}

.setting-section {
  margin-bottom: 24px;
}

.setting-section h3 {
  margin: 0 0 8px 0;
  color: #374151;
  font-size: 16px;
  font-weight: 600;
}

.setting-description {
  margin: 0 0 16px 0;
  color: #6b7280;
  font-size: 14px;
  line-height: 1.5;
}

.setting-item {
  display: flex;
  align-items: center;
  gap: 12px;
  margin-bottom: 16px;
}

.setting-item label {
  font-size: 14px;
  color: #374151;
  font-weight: 500;
  flex-shrink: 0;
}

.setting-control {
  flex: 1;
  min-width: 0;
  width: 100%;
}

.current-time,
.exchange-rate-info {
  font-size: 12px;
  color: #6b7280;
  background: #f3f4f6;
  padding: 8px 12px;
  border-radius: 4px;
}

.fee-info {
  background: #f0f9ff;
  border: 1px solid #bfdbfe;
  border-radius: 6px;
  padding: 12px;
  margin-top: 8px;
}

.fee-info p {
  margin: 0;
  font-size: 13px;
  color: #1e40af;
  line-height: 1.6;
}

.fee-info p:not(:last-child) {
  margin-bottom: 8px;
}

.setting-actions {
  display: flex;
  flex-wrap: wrap;
  gap: 12px;
}

/* 响应式设计 */
@media (max-width: 768px) {
  .settings-content {
    padding: 4px 0;
  }

  .setting-section {
    margin-bottom: 16px;
  }

  .setting-section h3 {
    font-size: 14px;
  }

  .setting-description {
    font-size: 13px;
    margin-bottom: 12px;
  }

  .setting-item {
    flex-direction: column;
    align-items: flex-start;
    gap: 8px;
    margin-bottom: 12px;
  }

  .setting-control {
    flex: none;
  }

  .exchange-rate-info {
    display: flex;
    flex-wrap: wrap;
    gap: 4px 12px;
  }
}

@media (max-width: 480px) {
  .setting-actions .booth-btn {
    flex: 1 1 120px;
    min-height: 40px;
  }
}
</style>