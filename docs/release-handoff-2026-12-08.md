# تسليم تحديثات تطبيق الزبون والتاجر والمنصة المركزية

٨ ديسمبر ٢٠٢٦

## ستيجنج

راجع طلبات الدمج إلى `staging-main` واعتمدها، ثم اسحب `staging-main` في كل مستودع.

- تطبيق الزبون عند `f6c0326`. [طلب الدمج ٥](https://github.com/Malwersh/wizzuser-stg/pull/5)
- تطبيق التاجر عند `e915cab`. [طلب الدمج ٩](https://github.com/Malwersh/whizzMerchants-stg/pull/9)
- كود المنصة المركزية عند `7332d05`. [طلب الدمج ٥](https://github.com/Malwersh/whizzCentralPlatform-stg/pull/5)

```sh
git fetch origin staging-main
git switch staging-main
git pull --ff-only origin staging-main
```

## بناء تطبيق الزبون للمتاجر

استخدم مستودع `Malwersh/wizzuser-stg` وفرع `production-release-candidate-6` عند المرجع المثبّت أدناه. ملف `config/production-storefront.json` يحدد إعداد الاتصال بخدمات الإنتاج. جهّز إعدادات الخرائط والتوقيع المعتمدة للمنصتين بالطريقة المستخدمة لإصدار الزبون السابق.

```sh
git fetch origin production-release-candidate-6
git switch --detach FETCH_HEAD
test "$(git rev-parse HEAD)" = de9b25bcc7ec9c8aa65f613c959992df7f1d06a7
cd frontend
flutter pub get
flutter build ipa --release --dart-define-from-file=config/production-storefront.json --build-number="${IOS_BUILD_NUMBER:?Set the customer iOS build number}"
flutter build appbundle --release --dart-define-from-file=config/production-storefront.json --build-number="${ANDROID_BUILD_NUMBER:?Set the customer Android build number}"
```

استخدم سجلّي التطبيق الحاليين `com.wiz.wizuserapp` في App Store Connect و`com.wiz.userapp` في Google Play. [مرجع إصدار الزبون على GitHub](https://github.com/Malwersh/wizzuser-stg/commit/de9b25bcc7ec9c8aa65f613c959992df7f1d06a7)

## بناء تطبيق التاجر للمتاجر

استخدم مستودع `Malwersh/whizzMerchants-stg` وفرع `production-release-candidate-10` عند المرجع المثبّت أدناه. جهّز ملف `frontend/.env` المحلي بمفتاح الخرائط المعتمد للإنتاج، وإعدادات توقيع التاجر للمنصتين.

```sh
git fetch origin production-release-candidate-10
git switch --detach FETCH_HEAD
test "$(git rev-parse HEAD)" = 0647ac389bd17ceae0c1d1f27e75820a683c415e
cd frontend
flutter pub get
flutter build ipa --release --dart-define=ENVIRONMENT=production --build-number="${IOS_BUILD_NUMBER:?Set the merchant iOS build number}"
flutter build appbundle --release --dart-define=ENVIRONMENT=production --build-number="${ANDROID_BUILD_NUMBER:?Set the merchant Android build number}"
```

استخدم سجلّي التطبيق الحاليين `com.whizz.merchants` في App Store Connect و`com.whizz.merchant` في Google Play. [مرجع إصدار التاجر على GitHub](https://github.com/Malwersh/whizzMerchants-stg/commit/0647ac389bd17ceae0c1d1f27e75820a683c415e)

لكل تطبيق، اضبط رقم بناء iOS ورقم بناء Android أعلى من آخر رقم مرفوع في سجل التطبيق المعني. حدّث رقم الإصدار التسويقي حسب الإصدار المعتمد في المتجر، باستخدام `--build-name` عند الحاجة. بعد البناء ارفع ملف `.ipa` من `build/ios/ipa/` إلى TestFlight، وملف `build/app/outputs/bundle/release/app-release.aab` إلى مسار الاختبار الداخلي في Google Play.

## ما يشمله التحديث

- **الزبون** تحديث بطاقات الرئيسية، وتوحيد الأرقام والتسميات العربية، وتحسين تحميل المتجر ومسار اختيار العنوان، وتوحيد شارة حالة الفرع بين الرئيسية وصفحة المتجر.
- **التاجر** ترتيب المنتجات ونموذج إضافتها، ودعم الأرقام العربية، وتوحيد مدخل المحافظ وإعدادات استقبال الطلبات، وإزالة اختصار الإرجاع القديم من الشريط العلوي. يظل مسار الإرجاع متاحًا من الطلب المرتبط بحالة إرجاع.
- **المنصة** إدارة الأقسام العامة والتصنيفات وأيقوناتها، واختيار التصنيفات وترتيبها في الشريط الثالث، ومسار مستقل للربط اليدوي بالفرع.
- **معاينة التوصيل** نُشر عرض الوقت والرسوم أثناء توقف الاستقبال في ستيجنج والإنتاج. تحققت معاينة «توست الجديد» المتوقف في ستيجنج. اختُبرت حالة فرع متوقف على الحزمة المرشحة بإعداد الإنتاج، وتحققت المعاينة الحية على فرع مفتوح في الإنتاج. لم يوجد فرع منشور ومتوقف مؤقتًا وقت الفحص الحي في الإنتاج. معاينة الرسوم والوقت لا تمنح صلاحية إنشاء طلب.
- **تسميات الأنشطة** نُشر حقل تسمية نوع النشاط العربية في خدمات بيانات المتاجر في ستيجنج والإنتاج.

## التحقق قبل اعتماد الحزم الموقّعة

- **الزبون** افتح الرئيسية وصفحة متجر، وافحص الأقسام والتصنيفات والأرقام العربية وحالة الفرع. اختبر تحديد عنوان بالخريطة ثم راجع وقت الوصول والرسوم.
- **التاجر** جرّب فتح المحافظ وإعدادات الاستقبال على الفرع الصحيح. أضف منتجًا تجريبيًا في ستيجنج بقسم وتصنيف وسعر بالأرقام العربية، وافحص ظهوره في منيو الزبون. افتح حالة إرجاع مؤهلة من الطلب.
- **المنصة** افحص ظهور شاشة الأقسام العامة، وجرّب ترتيب الشريط الثالث وأيقوناته والربط اليدوي في ستيجنج.

على نسخ التسليم المعزولة نجح ١١ اختبارًا للزبون في كل بيئة، و١٩ للتاجر في كل بيئة، و٩ لخدمات الزبون و٢٢ لخدمات المنصة. ونجح ٤٤ اختبارًا لمسارات معاينة التوصيل والتسعير على مصدر الخدمة. بناء الحزم الموقّعة والتحقق منها والرفع إلى المتاجر ضمن خطوات التسليم أعلاه.
