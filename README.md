# BitPay App v2
Welcome to BitPay App v2!

## Get Started
Install dependencies with `yarn` >= 14.15.0

## Translations

Translations are maintained in this repository with AI assistance. See
[the translation guide](locales/README.md) for language conventions, the glossary,
and the review workflow. Run `yarn translation:check` before submitting changes.

### IOS

1. Install Pods `cd ios && pod install && cd ..`
2. `yarn start` to start dev server
3. Build and deploy to simulator `yarn ios` or device `yarn ios:device`

### Android
1. `yarn start` to start dev server
2. Build and deploy to simulator or device `yarn android`

#### Accessing your local server
To make requests to your local server, first take your local BitPay server cert and copy it into `android/app/src/main/res/raw` folder in either .pem or .der format.
- To convert .crt to .der, run: `openssl x509 -in your_cert_name.crt -out your_cert_name.der -outform DER`

Then open `android/app/src/main/res/xml/network_security_config.xml` and add your local IP to the domain-config and your cert to the trust-anchors (without the file extension).

For example if your local IP is `123.0.0.7` and your cert is in `res/raw/lbitpay.der`: 

    <domain-config>
      ...
      <domain includeSubdomains="true">123.0.0.7</domain>
      <trust-anchors>
        <certificates src="@raw/lbitpay" />
      </trust-anchors>
    </domain-config>
    

### Price alert delivery

Deploy the BWS version that accepts `brazeDeviceId` before testing the updated app.
The app signs the Braze SDK device ID and profile ID as part of price alert registration.
It refreshes an existing registration on launch and foreground, and checks the target when
saving an alert. Each app identity keeps its own rules and notification settings.

If the SDK is unavailable, the app clears the delivery target and can still save alerts.
The next successful lookup restores delivery. Development builds normally skip Braze initialization
(`APP_ANALYTICS_ENABLED`). Use a Braze-enabled internal build for push testing.

While BWS accepts the temporary 0.1% threshold, hold the 5% chip for three seconds on the
Set or Edit Price Alert sheet. The chip changes to 0.1% with haptic feedback. Tap Save Price Alert
to confirm. Hold the chip again to restore 5%. A new alert still defaults to 10%.
Test with an asset already moving by at least 0.1% over 24 hours. Only the registered device
should receive the push. The normal 24-hour cooldown applies. Remove the gesture and the
temporary BWS threshold before public rollout.

### Redux Dev Tools
This project uses `react-redux` https://react-redux.js.org/ for state management. To take advantage of the tooling available, go to https://github.com/jhen0409/react-native-debugger and install the debugger.

1. To enable - make sure debugger is open - tap `D` in the hosting terminal window or shake the device 
2. A menu will popup - tap `Debug with Chrome`(IOS) or `Debug`(Android)
3. The logs should move from the terminal to the debugger

### Storybook
1. In `src/contants/config.ts` change `APP_LOAD_STORY_BOOK=false` to `APP_LOAD_STORY_BOOK=true`
2. Run `yarn <platform>` ex: `yarn ios`. Since we set `APP_LOAD_STORY_BOOK=true`, this runs Storybook instead of your actual app.

## Deeplinking
Test deeplinking via command line with these commands (note: ampersand must be escaped for multiple params): 

#### iOS
`npx uri-scheme open "bitpay://your/deeplink/path?params1=foo1\&param2=foo2" --ios`

#### Android
`npx uri-scheme open "bitpay://your/deeplink/path?param1=foo1\&param2=foo2" --android`

### Modifying the intent prefix
If you want to associate the app with a different intent prefix eg. `myapp://`:

1. Open `src/constants/config.ts`
2. Modify `APP_DEEPLINK_PREFIX` to your desired prefix eg. `myapp://` (with colon and slashes)
3. Update the OS specific configs:
  #### iOS
    1. Open `ios/BitPayApp/info.plist`
    2. Find `CFBundleURLSchemes` and modify the value to your desired prefix (without colon and slashes) eg. `myapp`
  #### Android
    1. Open `android/app/src/main/AndroidManifest.xml`
    2. Locate `<intent-filter><data android:scheme="...">` and modify the value to your desired prefix (without colon and slashes) eg. `myapp`
