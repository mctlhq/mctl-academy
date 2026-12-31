import { createApp } from "vue";
import "@mctlhq/ui/style.css";
import "./app.css";
import "./ecosystem.css";
import "./apps-menu.js";
import "./public-site.css";
import App from "./App.vue";
import { router } from "./router";
import { initTheme } from "./theme";

initTheme();

createApp(App).use(router).mount("#root");
