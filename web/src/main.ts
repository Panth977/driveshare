import { updates } from './lib/update.svelte.ts';
import { mount } from 'svelte';
import App from './App.svelte';
import './app.css';

updates.start();
mount(App, { target: document.getElementById('app')! });
