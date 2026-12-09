<script setup lang="ts">
import { ref } from "vue";
import { MButton } from "@mctlhq/ui";
import { authClient } from "../authClient";

const emit = defineEmits<{ signedIn: [] }>();
const email = ref("");
const password = ref("");
const pending = ref(false);
const error = ref(false);

async function signIn() {
  if (pending.value) return;
  pending.value = true;
  error.value = false;
  try {
    const result = await authClient.signIn.email({
      email: email.value,
      password: password.value,
      rememberMe: false,
    });
    if (result.error) {
      error.value = true;
      return;
    }
    emit("signedIn");
  } catch {
    error.value = true;
  } finally {
    password.value = "";
    pending.value = false;
  }
}
</script>

<template>
  <details class="reviewer-sign-in">
    <summary>Directory reviewer sign-in</summary>
    <form @submit.prevent="signIn">
      <label>Email <input v-model="email" required type="email" autocomplete="username" /></label>
      <label>
        Password
        <input v-model="password" required type="password" autocomplete="current-password" />
      </label>
      <MButton type="submit" :disabled="pending">Sign in</MButton>
      <p v-if="error" role="alert">Could not sign in with those reviewer credentials.</p>
    </form>
  </details>
</template>

<style scoped>
.reviewer-sign-in {
  margin-block-start: 1.5rem;
}
.reviewer-sign-in form {
  display: grid;
  gap: 0.75rem;
  justify-items: start;
  margin-block-start: 0.75rem;
}
.reviewer-sign-in label {
  display: grid;
  gap: 0.25rem;
}
</style>
