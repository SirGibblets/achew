<script lang="ts">
  import ChapterEditor from '../components/ChapterEditor.svelte';
  import { session } from '../stores/session';
</script>

<!-- Shows the editor only on its own step, as App.svelte does, so a step change is what unmounts it -->
{#if $session.step === 'chapter_editing'}
  <ChapterEditor />
{/if}
