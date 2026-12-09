import { createApp } from 'vue'
import ElementPlus from 'element-plus'
import zhCn from 'element-plus/es/locale/lang/zh-cn'
import 'element-plus/dist/index.css'
import '../styles.css'
import Options from './Options.vue'

createApp(Options).use(ElementPlus, { locale: zhCn }).mount('#app')
