import { useFonts } from 'expo-font';
import { Stack, DefaultTheme, ThemeProvider } from 'expo-router';
import Head from 'expo-router/head';
import * as SplashScreen from 'expo-splash-screen';
import { useEffect } from 'react';
import 'react-native-reanimated';

import {
  Poppins_300Light,
  Poppins_400Regular,
  Poppins_500Medium,
  Poppins_600SemiBold,
} from "@expo-google-fonts/poppins";
import {
  CormorantGaramond_500Medium,
  CormorantGaramond_600SemiBold,
  CormorantGaramond_500Medium_Italic,
} from "@expo-google-fonts/cormorant-garamond";

import { THEME } from '../src/constants/theme';
import { AppToast } from '../src/components/AppToast';

export {
  // Catch any errors thrown by the Layout component.
  ErrorBoundary,
} from 'expo-router';

export const unstable_settings = {
  initialRouteName: '(tabs)',
};

// Site-wide defaults; a screen's own <Head> (e.g. the product page) overrides them.
// Rendered even before fonts load, because the static export never loads fonts
// and would otherwise ship every page with an empty <title>.
const DEFAULT_TITLE = 'The Pretty Parcel by Neems | Demi-fine & Oxidised Jewellery, Hair Accessories';
const DEFAULT_DESCRIPTION =
  'Shop demi-fine and oxidised jewellery and hair accessories from The Pretty Parcel by Neems. Free shipping on orders over ₹999.';

function DefaultHead() {
  return (
    <Head>
      <title>{DEFAULT_TITLE}</title>
      <meta name="description" content={DEFAULT_DESCRIPTION} />
      <meta property="og:site_name" content="The Pretty Parcel" />
      <meta property="og:title" content={DEFAULT_TITLE} />
      <meta property="og:description" content={DEFAULT_DESCRIPTION} />
    </Head>
  );
}

// Prevent the splash screen from auto-hiding before asset loading is complete.
SplashScreen.preventAutoHideAsync();

export default function RootLayout() {
  const [loaded, error] = useFonts({
    Poppins_300Light,
    Poppins_400Regular,
    Poppins_500Medium,
    Poppins_600SemiBold,
    CormorantGaramond_500Medium,
    CormorantGaramond_600SemiBold,
    CormorantGaramond_500Medium_Italic,
  });

  // Expo Router uses Error Boundaries to catch errors in the navigation tree.
  useEffect(() => {
    if (error) throw error;
  }, [error]);

  useEffect(() => {
    if (loaded) {
      SplashScreen.hideAsync();
    }
  }, [loaded]);

  if (!loaded) {
    return <DefaultHead />;
  }

  return (
    <>
      <DefaultHead />
      <RootLayoutNav />
    </>
  );
}

function RootLayoutNav() {
  // Customize native navigation theme to match brand background & gold accents
  const appTheme = {
    ...DefaultTheme,
    colors: {
      ...DefaultTheme.colors,
      background: THEME.colors.background,
      primary: THEME.colors.primary,
      border: THEME.colors.border,
      card: THEME.colors.background,
      text: THEME.colors.text,
    },
  };

  return (
    <ThemeProvider value={appTheme}>
      <Stack>
        <Stack.Screen name="(tabs)" options={{ headerShown: false }} />
        <Stack.Screen name="auth/login" options={{ headerShown: false }} />
        <Stack.Screen name="auth/otp" options={{ headerShown: false }} />
        <Stack.Screen name="admin" options={{ headerShown: false }} />
        <Stack.Screen name="checkout/success" options={{ headerShown: false }} />
      </Stack>
      <AppToast />
    </ThemeProvider>
  );
}
