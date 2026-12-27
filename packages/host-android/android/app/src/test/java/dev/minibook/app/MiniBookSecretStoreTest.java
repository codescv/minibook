package dev.minibook.app;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertNotEquals;
import static org.junit.Assert.assertNotNull;
import static org.junit.Assert.assertNull;
import static org.junit.Assert.assertTrue;
import static org.junit.Assert.fail;

import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.security.SecureRandom;
import java.util.Arrays;
import java.util.HashMap;
import java.util.HashSet;
import java.util.Map;
import java.util.Set;
import javax.crypto.Cipher;
import javax.crypto.KeyGenerator;
import javax.crypto.SecretKey;
import javax.crypto.spec.GCMParameterSpec;
import org.junit.Before;
import org.junit.Test;

/**
 * Pure-JVM unit tests for {@link MiniBookSecretStore} using a real JCE {@code AES/GCM/NoPadding}
 * cipher and in-memory {@link MiniBookSecretStore.BackingStore}.
 */
public class MiniBookSecretStoreTest {
    private InMemoryBackingStore backing;
    private JceAesGcmCipher cipher;
    private MiniBookSecretStore store;

    private static final class InMemoryBackingStore implements MiniBookSecretStore.BackingStore {
        final Map<String, String> map = new HashMap<>();

        @Override
        public String getRaw(String key) {
            return map.get(key);
        }

        @Override
        public boolean putRaw(String key, String value) {
            map.put(key, value);
            return true;
        }

        @Override
        public boolean removeRaw(String key) {
            map.remove(key);
            return true;
        }

        @Override
        public Set<String> listKeys() {
            return new HashSet<>(map.keySet());
        }
    }

    private static final class JceAesGcmCipher implements MiniBookSecretStore.SecretCipher {
        private final SecretKey key;
        private final SecureRandom rng = new SecureRandom();

        JceAesGcmCipher() throws Exception {
            KeyGenerator kg = KeyGenerator.getInstance("AES");
            kg.init(256);
            this.key = kg.generateKey();
        }

        @Override
        public byte[] encrypt(String name, byte[] plaintext) throws Exception {
            byte[] iv = new byte[MiniBookSecretStore.GCM_IV_BYTES];
            rng.nextBytes(iv);
            Cipher c = Cipher.getInstance("AES/GCM/NoPadding");
            c.init(Cipher.ENCRYPT_MODE, key, new GCMParameterSpec(MiniBookSecretStore.GCM_TAG_BITS, iv));
            c.updateAAD(name.getBytes(StandardCharsets.UTF_8));
            byte[] ct = c.doFinal(plaintext);
            byte[] out = new byte[iv.length + ct.length];
            System.arraycopy(iv, 0, out, 0, iv.length);
            System.arraycopy(ct, 0, out, iv.length, ct.length);
            return out;
        }

        @Override
        public byte[] decrypt(String name, byte[] ivAndCiphertext) throws Exception {
            byte[] iv = Arrays.copyOfRange(ivAndCiphertext, 0, MiniBookSecretStore.GCM_IV_BYTES);
            byte[] ct = Arrays.copyOfRange(
                ivAndCiphertext, MiniBookSecretStore.GCM_IV_BYTES, ivAndCiphertext.length);
            Cipher c = Cipher.getInstance("AES/GCM/NoPadding");
            c.init(Cipher.DECRYPT_MODE, key, new GCMParameterSpec(MiniBookSecretStore.GCM_TAG_BITS, iv));
            c.updateAAD(name.getBytes(StandardCharsets.UTF_8));
            return c.doFinal(ct);
        }
    }

    @Before
    public void setUp() throws Exception {
        backing = new InMemoryBackingStore();
        cipher = new JceAesGcmCipher();
        store = new MiniBookSecretStore(backing, cipher);
    }

    @Test
    public void encryptsAtRestWithV1PrefixAndRoundTripsCrudAndList() throws Exception {
        store.set("custom_key", "sk-synthetic-secret-value");
        String stored1 = backing.getRaw("custom_key");
        assertNotNull(stored1);
        assertTrue(stored1.startsWith(MiniBookSecretStore.V1_PREFIX));
        assertFalse(stored1.contains("sk-synthetic-secret-value"));

        assertTrue(store.has("custom_key"));
        assertEquals("sk-synthetic-secret-value", store.get("custom_key"));
        assertEquals(Set.of("custom_key"), store.listNames());

        // Re-writing produces a fresh IV / ciphertext.
        store.set("custom_key", "sk-synthetic-secret-value");
        String stored2 = backing.getRaw("custom_key");
        assertNotEquals(stored1, stored2);
        assertEquals("sk-synthetic-secret-value", store.get("custom_key"));

        // Setting empty string removes the secret.
        store.set("custom_key", "");
        assertFalse(store.has("custom_key"));
        assertNull(store.get("custom_key"));
        assertTrue(store.listNames().isEmpty());

        // Explicit remove clears stored entry.
        store.set("qwen_key", "sk-synthetic-qwen");
        assertTrue(store.has("qwen_key"));
        store.remove("qwen_key");
        assertFalse(store.has("qwen_key"));
        assertNull(backing.getRaw("qwen_key"));
    }

    @Test
    public void lazilyMigratesLegacyPlaintextSecretsOnReadOrHas() {
        backing.putRaw("legacy_api_key", "sk-legacy-plaintext-123");

        // First get returns legacy secret AND transparently re-encrypts it on disk.
        assertEquals("sk-legacy-plaintext-123", store.get("legacy_api_key"));
        String migrated = backing.getRaw("legacy_api_key");
        assertNotNull(migrated);
        assertTrue(migrated.startsWith(MiniBookSecretStore.V1_PREFIX));
        assertFalse(migrated.contains("sk-legacy-plaintext-123"));
        assertEquals("sk-legacy-plaintext-123", store.get("legacy_api_key"));

        // has() also migrates legacy plaintext transparently.
        backing.putRaw("legacy_has_key", "sk-legacy-has-456");
        assertTrue(store.has("legacy_has_key"));
        assertTrue(backing.getRaw("legacy_has_key").startsWith(MiniBookSecretStore.V1_PREFIX));
        assertEquals("sk-legacy-has-456", store.get("legacy_has_key"));
    }

    @Test
    public void rejectsTamperedCiphertextSwappedKeysAndCipherFailuresWithoutPlaintextFallback()
        throws Exception {
        store.set("key_a", "sk-secret-a");
        String rawA = backing.getRaw("key_a");
        assertNotNull(rawA);

        // Moving ciphertext from key_a to key_b fails GCM AAD verification.
        backing.putRaw("key_b", rawA);
        assertNull(store.get("key_b"));
        assertFalse(store.has("key_b"));

        // Corrupted v1 payload returns null cleanly instead of falling back to plaintext.
        backing.putRaw("corrupt", "v1:not-valid-base64!!!");
        assertNull(store.get("corrupt"));
        assertFalse(store.has("corrupt"));

        // Failing cipher fails closed on set() without persisting plaintext.
        MiniBookSecretStore failingStore = new MiniBookSecretStore(
            backing,
            new MiniBookSecretStore.SecretCipher() {
                @Override
                public byte[] encrypt(String name, byte[] plaintext) throws Exception {
                    throw new IOException("Keystore unavailable");
                }

                @Override
                public byte[] decrypt(String name, byte[] ivAndCiphertext) throws Exception {
                    throw new IOException("Keystore unavailable");
                }
            }
        );
        try {
            failingStore.set("new_key", "sk-must-not-write-plain");
            fail("Expected IOException when cipher fails");
        } catch (IOException expected) {
            assertNull(backing.getRaw("new_key"));
        }
    }
}
