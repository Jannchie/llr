import { createApp } from "vue";
// Roku UI first, LLR's own sheet after it: the classes sit in the cascade
// layer roku, below any rule of ours, and our :root redefines its tokens.
import "@roku-ui/vue/components.css";
import "@roku-ui/vue/tokens.css";
import "./style.css";
import App from "./App.vue";

createApp(App).mount("#app");
